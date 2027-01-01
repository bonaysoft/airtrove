import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { D1_MAX_BOUND_PARAMETERS } from '@server/db/client'
import { movieKey, runStorageScanJob } from '@server/modules/library'
import { type JobHandlers, runJob } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { describe, expect, it, vi } from 'vitest'
import { fileVideo, testLibrary } from './library-fixtures'

function scanIndex() {
  const index = testLibrary().libraryCatalog.scanIndex
  if (!index) throw new Error('D1 catalog must support scan indexes.')
  return index
}

async function start(scanId: string, storageId = 'drive') {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, created_at, updated_at)
      VALUES (?, 'Drive', 's3', 'https://s3.test', 'media', 'encrypted', 1, 1) ON CONFLICT DO NOTHING`).bind(storageId),
    env.DB.prepare("UPDATE jobs SET status = 'succeeded' WHERE dedupe_key = ? AND status = 'running'").bind(storageId),
    env.DB.prepare(`INSERT INTO jobs (id, kind, dedupe_key, payload, status, lease_expires_at, run_after, created_at, updated_at)
      VALUES (?, 'storage_scan', ?, '{}', 'running', 9999999999999, 0, 1, 1)`).bind(scanId, storageId),
  ])
}

function movie(n: number, prefix = 'Movies') {
  const name = `'电影"${n}.mkv`
  const path = `${prefix}/${name}`
  return {
    id: `movie-${n}`,
    path,
    file: { key: path, name, sizeBytes: n, revision: `version ${n}` },
  }
}

const folder = { id: 'folder', path: 'Movies' }

async function publish() {
  await start('first')
  await scanIndex().stage('drive', 'first', [folder, movie(1), movie(2)])
  await scanIndex().commit('drive', 'first', 'scope', 'a')
  return scanIndex()
}

describe('unidentified files in D1', () => {
  it('removes only old pending files absent from every page of the same storage', async () => {
    await start('previous')
    await start('current')
    await start('elsewhere', 'other')
    const repo = testLibrary().unidentifiedFilesRepo
    const insert = (id: string, status = 'unidentified', storage = 'drive', created = 1, updated = created) =>
      env.DB.prepare(`INSERT INTO storage_unidentified_files
        (id, storage_id, scan_id, object_key, path, name, size_bytes, collection_type, status, reason, guess_title, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 20, 'music', ?, 'failed', 'Song', ?, ?)`).bind(
        id,
        storage,
        storage === 'drive' ? 'previous' : 'elsewhere',
        id,
        id,
        id,
        status,
        created,
        updated,
      )
    await env.DB.batch([
      insert('missing'),
      insert('listed'),
      insert('last'),
      insert('skipped', 'skipped'),
      insert('confirmed', 'matched'),
      insert('other', 'unidentified', 'other'),
      insert('concurrent', 'unidentified', 'drive', 10),
      insert('retried', 'unidentified', 'drive', 1, 11),
    ])
    await repo.markListed('drive', 'current', [...Array.from({ length: 201 }, (_, i) => String(i)), 'listed'])
    const matches = await repo.markListed('drive', 'current', ['last', 'confirmed', 'skipped'])
    expect([...matches.keys()]).toEqual(['confirmed'])
    await repo.forgetMissing('drive', 'current', 10, 12)
    await repo.forgetMissing('drive', 'current', 10, 13)
    expect(await repo.get('missing')).toBeNull()
    expect(await repo.get('listed')).toMatchObject({ scanId: 'current', updatedAt: 1 })
    expect(await repo.get('skipped')).toMatchObject({ status: 'skipped' })
    expect(await repo.get('confirmed')).toMatchObject({ status: 'matched', scanId: 'previous' })
    expect(await repo.resolve('listed', { status: 'skipped', match: null, updatedAt: 14 })).toBe(false)
    expect(await repo.inFolder({ storageId: 'drive', collectionType: 'music', folder: '' })).toEqual([])
    expect(await repo.countByStorage({ status: 'unidentified', reason: 'no_match' })).toEqual({})
    const retries = { status: 'unidentified', reason: 'failed' } as const
    expect(await repo.countByStorage(retries)).toEqual({ drive: 4, other: 1 })
    expect(
      (await repo.list({ ...retries, storageId: 'drive', limit: 10, offset: 0 })).items.map((row) => row.id).sort(),
    ).toEqual(['concurrent', 'last', 'listed', 'retried'])
  })
})

describe('storage scan indexes in D1', () => {
  it('reads only a bounded window or the identities touched by the change feed', async () => {
    const index = await publish()
    expect((await index.read('drive', 'scope', { after: folder.path, limit: 1 }))?.entries).toEqual([movie(1)])
    expect((await index.read('drive', 'scope', { after: movie(1).path, limit: 1 }))?.entries).toEqual([movie(2)])
    expect((await index.read('drive', 'scope', { ids: [movie(2).id] }))?.entries).toEqual([movie(2)])
    expect((await index.read('drive', 'scope', { paths: [movie(1).path] }))?.entries).toEqual([movie(1)])
  })

  it('stages over 2 MB in bounded statements, replays pages and publishes all entries together', async () => {
    await start('scan')
    const index = scanIndex()
    const files = Array.from({ length: 1000 }, (_, n) => movie(n, '影'.repeat(400)))
    const statements = vi.spyOn(env.DB, 'prepare')
    try {
      await index.stage('drive', 'scan', files)
      await index.stage('drive', 'scan', files)
      await index.stage('drive', 'scan', [folder, folder])
      expect(await index.read('drive', 'scope')).toBeNull()
      await index.commit('drive', 'scan', 'scope', 'a')
      expect(await scanIndex().read('drive', 'elsewhere')).toBeNull()
      const result = await scanIndex().read('drive', 'scope')
      expect(result?.checkpoint).toBe('a')
      expect(result?.entries).toHaveLength(1001)
      expect(new Map(result?.entries.map((entry) => [entry.id, entry]))).toEqual(
        new Map([folder, ...files].map((entry) => [entry.id, entry])),
      )
      expect(statements.mock.calls.length).toBeGreaterThan(0)
      expect(statements.mock.calls.length).toBeLessThan(25)
      for (const [query] of statements.mock.calls)
        expect(query.match(/\?/g)?.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS)
    } finally {
      statements.mockRestore()
    }
  })

  it('keeps the previous snapshot until publication succeeds, then purges obsolete and abandoned entries', async () => {
    const index = await publish()
    const before = await index.read('drive', 'scope')
    await start('abandoned')
    await index.stage('drive', 'abandoned', [movie(5)])
    await start('next')
    await index.stage('drive', 'next', [movie(3)])
    await expect(index.commit('drive', 'abandoned', 'scope', 'bad')).rejects.toThrow()
    await expect(index.stage('drive', 'abandoned', [movie(4)])).rejects.toThrow()
    expect(await index.read('drive', 'scope')).toEqual(before)
    await env.DB.prepare(`CREATE TRIGGER stop_publication BEFORE UPDATE OF checkpoint ON storage_scan_snapshots
      BEGIN SELECT RAISE(ABORT, 'publication interrupted'); END`).run()
    try {
      await expect(index.commit('drive', 'next', 'next-scope', 'b')).rejects.toThrow()
      expect(await index.read('drive', 'scope')).toEqual(before)
      expect(await index.read('drive', 'next-scope')).toBeNull()
    } finally {
      await env.DB.prepare('DROP TRIGGER stop_publication').run()
    }
    await index.commit('drive', 'next', 'next-scope', 'b')
    await expect(index.stage('drive', 'next', [movie(4)])).rejects.toThrow()
    await expect(index.commit('drive', 'first', 'scope', 'bad')).rejects.toThrow()
    expect(await index.read('drive', 'scope')).toBeNull()
    expect(await index.read('drive', 'next-scope')).toEqual({ checkpoint: 'b', entries: [movie(3)] })
    expect(await env.DB.prepare('SELECT count(*) FROM storage_scan_snapshot_entries').first('count(*)')).toBe(1)
    expect(await env.DB.prepare('SELECT count(*) FROM storage_scan_snapshots').first('count(*)')).toBe(1)
  })

  it('retains a committed snapshot when its job history is purged and can still replace it', async () => {
    const index = await publish()
    const before = await index.read('drive', 'scope')
    await start('next')
    await env.DB.prepare("DELETE FROM jobs WHERE id = 'first'").run()
    expect(await index.read('drive', 'scope')).toEqual(before)
    await index.stage('drive', 'next', [folder])
    await index.commit('drive', 'next', 'scope', 'b')
    expect(await index.read('drive', 'scope')).toEqual({ checkpoint: 'b', entries: [folder] })
  })

  it('rejects conflicting paths or metadata for one remote ID and rolls back the entire staged page', async () => {
    await start('scan')
    const index = scanIndex()
    await index.stage('drive', 'scan', [movie(1)])
    for (const conflict of [
      { ...movie(1), path: 'elsewhere' },
      { ...movie(1), file: { ...movie(1).file, revision: 'new' } },
      { id: movie(1).id, path: movie(1).path },
      { id: 'folder-at-file-path', path: movie(1).path },
    ]) {
      await expect(index.stage('drive', 'scan', [movie(2), conflict])).rejects.toThrow()
    }
    await expect(index.stage('drive', 'scan', [movie(3), { ...movie(4), id: movie(3).id }])).rejects.toThrow()
    await index.commit('drive', 'scan', 'scope', 'ok')
    expect(await index.read('drive', 'scope')).toEqual({ checkpoint: 'ok', entries: [movie(1)] })
  })

  it('keeps the smallest ID when a drive lists one path twice, within a page or across pages', async () => {
    await start('scan')
    const index = scanIndex()
    const twin = (id: string) => ({ ...movie(1), id, file: { ...movie(1).file, revision: id } })
    const dropped = (droppedId: string, keptId: string) => [{ droppedId, keptId, path: movie(1).path }]
    expect(await index.stage('drive', 'scan', [folder, twin('b'), twin('c'), movie(2)])).toEqual(dropped('c', 'b'))
    expect(await index.stage('drive', 'scan', [twin('d')])).toEqual(dropped('d', 'b'))
    expect(await index.stage('drive', 'scan', [twin('a'), twin('b')])).toEqual(dropped('b', 'a'))
    expect(await index.stage('drive', 'scan', [twin('b')])).toEqual(dropped('b', 'a'))
    await expect(index.stage('drive', 'scan', [twin('0'), { ...twin('a'), path: 'elsewhere' }])).rejects.toThrow()
    await expect(index.stage('drive', 'scan', [{ ...twin('a'), file: movie(1).file }])).rejects.toThrow()
    await expect(
      index.stage('drive', 'scan', [twin('a'), twin('z'), { ...twin('z'), path: 'wrong' }]),
    ).rejects.toThrow()
    await index.commit('drive', 'scan', 'scope', 'ok')
    expect((await index.read('drive', 'scope'))?.entries).toEqual([folder, twin('a'), movie(2)])
  })

  it('reconciles a complete scan with duplicate file paths [spec: library/scan-duplicate-paths]', async () => {
    await start('scan')
    const name = 'Kept (2020).mkv'
    const key = `Movies/${name}`
    const gone = await fileVideo({ storageId: 'drive', mediaType: 'movie', tmdbId: 2, fileName: 'Gone.mkv' })
    const secret = env.connectorCredentialsSecret
    const credentials = await encryptConnectorPayload(secret, { accessKeyId: 'test', secretAccessKey: 'test' })
    await env.DB.batch([
      env.DB.prepare("UPDATE storages SET credentials_encrypted = ? WHERE id = 'drive'").bind(credentials),
      env.DB.prepare('UPDATE jf_media_files SET updated_at = 0 WHERE id = ?').bind(gone.id),
      env.DB.prepare(`UPDATE jobs SET status = 'queued', payload = '{"storageId":"drive","mode":"full"}',
        lease_expires_at = NULL WHERE id = 'scan'`),
    ])
    const deps = { ...createDeps(env), jobQueue: { send: async () => {} } }
    const s3 = deps.storageGateways!.s3!
    s3.startChanges = async () => 'checkpoint'
    s3.readChanges = async () => null
    s3.listFiles = async (_config, { cursor }) => ({
      files: (cursor ? ['a', 'd'] : ['c', 'b']).map((objectId) => ({
        objectId,
        key,
        name,
        sizeBytes: objectId.charCodeAt(0),
      })),
      cursor: cursor ? null : 'next',
      folders: [folder],
    })
    const locate = async () => ({
      collection: 'movies' as const,
      items: [{ key: movieKey(1), card: { title: 'Kept' } }],
    })
    deps.mediaKinds = { ...testMediaKinds, library: [{ ...testMediaKinds.video.library, locate }] }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handlers = { storage_scan: (job) => runStorageScanJob(deps, secret, job) } as JobHandlers
    try {
      await runJob(deps, 'scan', handlers)
      expect(await deps.jobsRepo.get('scan')).toMatchObject({
        status: 'queued',
        progress: { cursor: 'next', addedCount: 1, lastError: null },
      })
      expect(await deps.libraryCatalog.filesOf('drive')).toHaveLength(2)
      await runJob(deps, 'scan', handlers)
      expect(await deps.jobsRepo.get('scan')).toMatchObject({
        status: 'succeeded',
        progress: { processedCount: 2, updatedCount: 1, removedCount: 1 },
      })
      expect(await deps.libraryCatalog.filesOf('drive')).toMatchObject([{ key, sizeBytes: 'a'.charCodeAt(0) }])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"keptId":"a","droppedId":"b"'))
    } finally {
      warn.mockRestore()
    }
  })

  it('can publish an empty snapshot and invalidates committed and staged data only for the chosen storage', async () => {
    const index = await publish()
    await start('other-scan', 'other')
    await index.stage('other', 'other-scan', [])
    await index.commit('other', 'other-scan', 'scope', 'empty')
    await start('pending')
    await index.stage('drive', 'pending', [movie(8)])
    await expect(index.commit('other', 'pending', 'scope', 'bad')).rejects.toThrow()
    await index.invalidate('drive')
    await expect(index.commit('drive', 'pending', 'scope', 'bad')).rejects.toThrow()
    expect(await index.read('drive', 'scope')).toBeNull()
    expect(await index.read('other', 'scope')).toEqual({ checkpoint: 'empty', entries: [] })
    expect(await env.DB.prepare('SELECT count(*) FROM storage_scan_snapshot_entries').first('count(*)')).toBe(0)
  })

  it('advances only the changed entries and supports path swaps, replacements and cursor-only updates', async () => {
    const index = await publish()
    await env.DB.prepare(`UPDATE storage_scan_snapshot_entries SET updated_at = 42 WHERE remote_id = 'folder'`).run()
    const swapped = [
      { ...movie(1), id: movie(2).id },
      { ...movie(2), id: movie(1).id },
    ]
    await index.advance('drive', 'scope', 'a', 'b', swapped, [])
    const next = await index.read('drive', 'scope')
    expect(next?.checkpoint).toBe('b')
    expect(next?.entries).toEqual(expect.arrayContaining([folder, ...swapped]))
    const added = Array.from({ length: 198 }, (_, n) => movie(n + 10))
    const replacement = { ...movie(1), id: 'new' }
    await index.advance('drive', 'scope', 'b', 'c', [replacement, ...added], [movie(2).id])
    await index.advance(
      'drive',
      'scope',
      'c',
      'd',
      [],
      added.map(({ id }) => id),
    )
    await index.advance('drive', 'scope', 'd', 'e', [], [])
    const result = await scanIndex().read('drive', 'scope')
    expect(result?.checkpoint).toBe('e')
    expect(result?.entries).toHaveLength(3)
    expect(result?.entries).toEqual(expect.arrayContaining([folder, replacement, swapped[1]]))
    expect(
      await env.DB.prepare("SELECT updated_at FROM storage_scan_snapshot_entries WHERE remote_id = 'folder'").first(
        'updated_at',
      ),
    ).toBe(42)
  })

  it('rejects a cancelled or expired scan even before another job replaces it', async () => {
    const index = await publish()
    const before = await index.read('drive', 'scope')
    await start('pending')
    await index.stage('drive', 'pending', [movie(9)])
    await env.DB.prepare("UPDATE jobs SET lease_expires_at = 1 WHERE id = 'pending'").run()
    await expect(index.commit('drive', 'pending', 'scope', 'bad')).rejects.toThrow()
    await env.DB.prepare(
      `UPDATE jobs SET lease_expires_at = 9999999999999, payload = '{"cancelRequested":true}' WHERE id = 'pending'`,
    ).run()
    await expect(index.stage('drive', 'pending', [movie(3)])).rejects.toThrow()
    await expect(index.commit('drive', 'pending', 'scope', 'bad')).rejects.toThrow()
    expect(await index.read('drive', 'scope')).toEqual(before)
  })

  it('lets only one competing delta consume the same checkpoint', async () => {
    const index = await publish()
    const results = await Promise.allSettled([
      index.advance('drive', 'scope', 'a', 'b', [movie(3)], [movie(1).id]),
      scanIndex().advance('drive', 'scope', 'a', 'c', [movie(4)], [movie(2).id]),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    const firstWon = results[0].status === 'fulfilled'
    const result = await index.read('drive', 'scope')
    expect(result?.checkpoint).toBe(firstWon ? 'b' : 'c')
    expect(result?.entries).toHaveLength(3)
    expect(result?.entries).toEqual(
      expect.arrayContaining(firstWon ? [folder, movie(2), movie(3)] : [folder, movie(1), movie(4)]),
    )
  })

  it('never moves the cursor or deletes a file on stale, conflicting or interrupted deltas', async () => {
    const index = await publish()
    const before = await index.read('drive', 'scope')
    const removed = [movie(1).id]
    await expect(index.advance('drive', 'scope', 'old', 'b', [movie(3)], removed)).rejects.toThrow()
    await expect(index.advance('drive', 'elsewhere', 'a', 'b', [movie(3)], removed)).rejects.toThrow()
    await expect(
      index.advance('drive', 'scope', 'a', 'b', [movie(3), { ...movie(4), id: movie(3).id }], removed),
    ).rejects.toThrow()
    await expect(
      index.advance('drive', 'scope', 'a', 'b', [movie(3), { ...movie(2), id: 'new' }], removed),
    ).rejects.toThrow()
    expect(await index.read('drive', 'scope')).toEqual(before)
    await env.DB.prepare(`CREATE TRIGGER stop_advance BEFORE UPDATE OF checkpoint ON storage_scan_snapshots
      BEGIN SELECT RAISE(ABORT, 'advance interrupted'); END`).run()
    try {
      await expect(index.advance('drive', 'scope', 'a', 'b', [movie(3)], removed)).rejects.toThrow()
      expect(await index.read('drive', 'scope')).toEqual(before)
    } finally {
      await env.DB.prepare('DROP TRIGGER stop_advance').run()
    }
  })
})

describe('ZPan scans with a D1 index', () => {
  async function workspace() {
    await start('initial')
    const secret = env.connectorCredentialsSecret
    const credentials = await encryptConnectorPayload(secret, {
      clientId: 'client',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    })
    await env.DB.prepare(
      "UPDATE storages SET kind='zpan', endpoint='https://zpan.test', prefix='Media', credentials_encrypted=? WHERE id='drive'",
    )
      .bind(credentials)
      .run()
    const deps = { ...createDeps(env), jobQueue: { send: async () => {} } }
    deps.zpanOAuth!.refresh = async () => ({
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresAt: Date.now() + 900000,
    })
    const locate = vi.fn(async () => ({
      collection: 'movies' as const,
      items: [{ key: movieKey(1), card: { title: 'Movie' } }],
    }))
    deps.mediaKinds = { ...testMediaKinds, library: [{ ...testMediaKinds.video.library, locate }] }
    const handlers = { storage_scan: (job) => runStorageScanJob(deps, secret, job) } as JobHandlers
    const file = (id: string) => ({
      id,
      name: `${id} (2020).mkv`,
      parent: 'Media/Movies',
      dirtype: 0,
      size: 123,
      updatedAt: '2026-01-01T00:00:00Z',
    })
    const files = [file('One'), file('Two')]
    const calls: string[] = []
    const feed = new Map<string, unknown>()
    let status = 200
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      const token = url.searchParams.get('pageToken') ?? ''
      if (url.pathname === '/api/object-changes') {
        calls.push(`feed:${token}`)
        if (status !== 200) return new Response(null, { status })
        return Response.json(feed.get(token) ?? { items: [], nextPageToken: null, nextCheckpoint: 'start' })
      }
      const parent = url.searchParams.get('parent')
      const name = url.searchParams.get('name')
      calls.push(name ?? parent ?? '')
      return Response.json({
        items:
          parent === 'Media'
            ? [{ id: 'folder', name: 'Movies', dirtype: 1 }]
            : [
                ...files.filter((f) => f.parent === parent && (!name || f.name === name)),
                ...(parent === 'Media/Movies' && !name && files.some((f) => f.parent === 'Media/Movies/New')
                  ? [{ id: 'new', name: 'New', dirtype: 1 }]
                  : []),
              ],
        nextPageToken: null,
      })
    })
    async function scan(id: string, mode = 'incremental') {
      if (id !== 'initial') await start(id)
      await env.DB.prepare("UPDATE jobs SET status='queued',payload=?,created_at=?,lease_expires_at=NULL WHERE id=?")
        .bind(JSON.stringify({ storageId: 'drive', mode }), Date.now(), id)
        .run()
      calls.length = 0
      locate.mockClear()
      await runJob(deps, id, handlers)
      expect(await deps.jobsRepo.get(id)).toMatchObject({ status: 'succeeded', progress: { lastError: null } })
      return (await deps.libraryCatalog.filesOf('drive')).map((f) => f.key).sort()
    }
    return {
      file,
      files,
      feed,
      calls,
      locate,
      scan,
      request,
      fail: (code: number) => {
        status = code
      },
    }
  }

  it('replays paginated updates and additions once', async () => {
    const { file, files, feed, calls, locate, scan, request } = await workspace()
    try {
      expect(await scan('initial')).toHaveLength(2)
      expect(calls).toEqual(['feed:', 'Media', 'Media/Movies'])
      files[0]!.updatedAt = '2026-01-02T00:00:00Z'
      files.push(file('Three'))
      const change = ({ id, name, parent }: (typeof files)[number]) => ({
        id,
        revision: '2',
        object: { name, parent, kind: 'file' },
      })
      feed.set('start', { items: [change(files[0]!)], nextPageToken: 'continue', nextCheckpoint: null })
      feed.set('continue', { items: files.map(change), nextPageToken: null, nextCheckpoint: 'end' })
      expect(await scan('second')).toEqual(files.map((f) => `${f.parent}/${f.name}`).sort())
      expect(calls).toEqual(['feed:start', 'feed:continue', ...files.map((f) => f.name)])
      expect(locate).toHaveBeenCalledTimes(2)
      feed.set('end', { items: [], nextPageToken: null, nextCheckpoint: 'third' })
      expect(await scan('third')).toHaveLength(3)
      expect(calls).toEqual(['feed:end'])
      expect(locate).not.toHaveBeenCalled()
      const moved = file('Four')
      moved.parent = 'Media/Movies/New'
      feed.set('third', { items: [change(moved)], nextPageToken: null, nextCheckpoint: 'fourth' })
      files.push(moved)
      expect(await scan('fourth')).toContain(`${moved.parent}/${moved.name}`)
      expect(calls).toContain('Media')
    } finally {
      request.mockRestore()
    }
  })

  it('walks again after expiry, without a feed and on demand', async () => {
    const { files, calls, scan, request, fail } = await workspace()
    try {
      await scan('initial')
      files.pop()
      fail(410)
      expect(await scan('expired')).toHaveLength(1)
      expect(calls).toEqual(['feed:start', 'feed:', 'Media', 'Media/Movies'])
      fail(404)
      await scan('unsupported')
      expect(calls).toEqual(['feed:', 'Media', 'Media/Movies'])
      fail(200)
      await scan('rebuilt')
      await scan('forced', 'full')
      expect(calls).toEqual(['feed:', 'Media', 'Media/Movies'])
    } finally {
      request.mockRestore()
    }
  })
})
