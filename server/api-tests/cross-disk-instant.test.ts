import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import { fulfilDueRequests } from '@server/modules/requests'
import type { ShareFile, StorageGateway } from '@server/modules/storage'
import { addonPage, addonRelease, anynabManifest } from '@server/test-support/anynab-addon'
import worker from '@server/worker'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeCloud } from '../../scripts/fake-cloud/cloud'
import { connectNode } from './node-session'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

const INDEX = 'https://airindex.test'
const TARGET_KIND = '123pan' as const
const TARGET_ID = 'storage-123pan'
const SOURCE_KIND = 'quark' as const
const SOURCE_ID = 'storage-quark'
const MOVIE_KEY = 'tmdb:movie:9002'
const runEnv = { ...env }

const MD5_PART1 = '11'.repeat(16)
const MD5_PART2 = '22'.repeat(16)

type Session = { userId: string; cookie: string }

function api(path: string, session: Session, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), runEnv)
}

async function signIn(name: string, role: 'user' | 'admin'): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).bind(userId, name, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

const SHARE_BAD = addonRelease(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'bad-pin',
    tmdbid: '9002',
    size: '4000000000',
    seeders: '100',
  },
  { id: 'share-bad', title: 'Film 9002 (2026) 1080p WEB-DL H.264', link: 'https://mock.test/s/share-bad' },
)

const SHARE_GOOD = addonRelease(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'good-pin',
    tmdbid: '9002',
    size: '4000000000',
    seeders: '50',
  },
  { id: 'share-good', title: 'Film 9002 (2026) 1080p WEB-DL H.264', link: 'https://mock.test/s/share-good' },
)

const TORRENT_4K = addonRelease(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    tmdbid: '9002',
    size: '8000000000',
    seeders: '100',
  },
  { id: 'torrent-4k', title: 'Film 9002 2160p WEB-DL HDR' },
)

const held = new Set<string>([MD5_PART1])

function targetGateway(seen?: Map<string, number>): StorageGateway {
  return {
    digests: { algorithms: ['md5'] },
    async probe() {},
    async createMultipartUpload(_config, input) {
      const md5 = input.digests?.md5
      if (seen && md5) seen.set(md5, (seen.get(md5) ?? 0) + 1)
      if (md5 && held.has(md5)) return { providerUploadId: 'up', instant: true, resultEtag: md5 }
      return { providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }
    },
    async presignUploadPart() {
      return { partNumber: 1, url: '', method: 'PUT' as const, expiresAt: Date.now() + 60_000 }
    },
    async completeMultipartUpload() {
      return { etag: null }
    },
    async abortMultipartUpload() {},
    async listFiles() {
      return { files: [], cursor: null }
    },
    async locateUpload(_config, objectKey) {
      return objectKey
    },
  }
}

function sourceGateway(filesFor: (url: string) => ShareFile[]): StorageGateway {
  return {
    ...targetGateway(),
    digests: undefined,
    shareDigests: ['md5'],
    async listShareFiles(_config, input) {
      return filesFor(input.url)
    },
  }
}

function movieUpstream() {
  return async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href === `${INDEX}/anynab/manifest`) return Response.json(anynabManifest({ kinds: ['movie', 'tv'] }))
    if (url.origin === 'https://api.themoviedb.org' && /^\/3\/movie\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.match(/(\d+)$/)?.[1])
      return Response.json({
        id,
        title: `Film ${id}`,
        original_title: `Film ${id}`,
        release_date: '2026-03-01',
        poster_path: null,
      })
    }
    if (url.origin === 'https://api.themoviedb.org' && /^\/3\/movie\/\d+\/external_ids$/.test(url.pathname)) {
      return Response.json({ imdb_id: null })
    }
    return new Response(null, { status: 404 })
  }
}

async function describeMovieRequest(member: Session): Promise<string> {
  const itemId = await requestedItemId(MOVIE_KEY, 'Film 9002')
  const id = crypto.randomUUID()
  const now = Date.now()
  await insertRequest({
    id,
    userId: member.userId,
    itemId,
    status: 'approved',
    nextSearchAt: now - 1,
    at: now - 1,
  }).run()
  return id
}

async function insertStorage(input: { id: string; name: string; kind: '123pan' | 'quark'; isDefault: boolean }) {
  const sealed = await encryptConnectorPayload(runEnv.connectorCredentialsSecret, { driveSession: 'test-token' })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'online', NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(
      input.id,
      input.name,
      input.kind,
      `https://${input.kind}.mock.test`,
      'media',
      'auto',
      null,
      null,
      sealed,
      JSON.stringify({ directories: { movie: 'Movies' } }),
      input.isDefault ? 1 : 0,
      Date.now(),
      Date.now(),
    )
    .run()
}

async function transferRows() {
  const rows = (
    await env.DB.prepare(
      'SELECT request_id, release_id, status, error, filed_at, progress_json FROM share_transfers ORDER BY created_at',
    ).all()
  ).results as Array<{
    request_id: string
    release_id: string
    status: string
    error: string | null
    filed_at: number | null
    progress_json: string | null
  }>
  return rows.map((row) => ({
    requestId: row.request_id,
    releaseId: row.release_id,
    status: row.status,
    error: row.error,
    filedAt: row.filed_at,
    progress: row.progress_json ? (JSON.parse(row.progress_json) as Record<string, unknown>) : {},
  }))
}

async function downloadCount() {
  return (await env.DB.prepare('SELECT COUNT(*) AS n FROM downloads').first<{ n: number }>())?.n ?? 0
}

async function installIndexer(admin: Session) {
  const indexer = await api('/api/indexers', admin, {
    method: 'POST',
    body: JSON.stringify({
      description: 'AirIndex',
      kind: 'anynab',
      endpoint: `${INDEX}/anynab`,
      enabled: true,
      credentials: { apiKey: 'index-key' },
      options: {},
    }),
  })
  expect(indexer.status).toBe(201)
}

async function connectOnlineNode(admin: Session): Promise<WebSocket> {
  const downloader = await api('/api/downloaders', admin, {
    method: 'POST',
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloader.status).toBe(201)
  const downloaderId = ((await downloader.json()) as { id: string }).id
  const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
  const ws = session.webSocket as WebSocket
  ws.accept()
  const welcome = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
    ws.addEventListener(
      'message',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
  await welcome
  return ws
}

describe('a film request reuses a cross-drive share by digest [spec: requests/cross-disk-instant]', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    held.clear()
    held.add(MD5_PART1)
    vi.stubGlobal('fetch', movieUpstream())
    await addTmdbSource()
    await insertStorage({ id: TARGET_ID, name: '123 Pan', kind: TARGET_KIND, isDefault: true })
    await insertStorage({ id: SOURCE_ID, name: 'Quark', kind: SOURCE_KIND, isDefault: false })
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('falls through a cross-drive miss to the next candidate and files it with no download', async () => {
    await installIndexer(admin)
    const deps = createDeps(runEnv)
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway(),
      [SOURCE_KIND]: sourceGateway((url) => {
        if (url.endsWith('share-bad')) {
          return [
            {
              id: 'bad-file',
              path: 'Film 9002 (2026) 1080p.mkv',
              sizeBytes: 4 * 1024 ** 3,
              digests: [{ algorithm: 'sha256', value: 'ff'.repeat(32) }],
            },
          ]
        }
        return [
          {
            id: 'good-file',
            path: 'Film 9002 (2026) 1080p.mkv',
            sizeBytes: 4 * 1024 ** 3,
            digests: [{ algorithm: 'md5', value: MD5_PART1 }],
          },
        ]
      }),
    }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname.startsWith('/anynab/')) {
        if (url.pathname === '/anynab/manifest') return Response.json(anynabManifest({ kinds: ['movie', 'tv'] }))
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(addonPage([SHARE_BAD, SHARE_GOOD]))
        return new Response(addonPage([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    expect(await downloadCount()).toBe(0)
    expect((await transferRows()).map((row) => [row.releaseId, row.status])).toEqual([
      ['share-bad', 'failed'],
      ['share-good', 'completed'],
    ])
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('resumes a partially-transferred cross-drive share on the next search without rewriting the confirmed part', async () => {
    // [spec: requests/cross-disk-instant-resumes]
    await installIndexer(admin)
    const deps = createDeps(runEnv)
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway(),
      [SOURCE_KIND]: sourceGateway(() => [
        {
          id: 'cd1',
          path: 'Film 9002 (2026) CD1.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART1 }],
        },
        {
          id: 'cd2',
          path: 'Film 9002 (2026) CD2.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART2 }],
        },
      ]),
    }

    const twoPartShare = addonRelease(
      {
        protocol: 'cloudshare',
        provider: SOURCE_KIND,
        passcode: 'parts-pin',
        tmdbid: '9002',
        size: '4000000000',
        seeders: '10',
      },
      { id: 'share-parts', title: 'Film 9002 (2026) 1080p WEB-DL H.264', link: 'https://mock.test/s/share-parts' },
    )

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname.startsWith('/anynab/')) {
        if (url.pathname === '/anynab/manifest') return Response.json(anynabManifest({ kinds: ['movie', 'tv'] }))
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(addonPage([twoPartShare]))
        return new Response(addonPage([]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)

    await fulfilDueRequests(deps, runEnv, Date.now())
    const afterFirst = await transferRows()
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]).toMatchObject({ releaseId: 'share-parts', status: 'failed' })
    expect(Object.keys(afterFirst[0].progress)).toHaveLength(1)
    expect(await downloadCount()).toBe(0)

    held.add(MD5_PART2)
    await env.DB.prepare('UPDATE requests SET next_search_at = ? WHERE id = ?')
      .bind(Date.now() - 1, requestId)
      .run()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const afterRetry = await transferRows()
    expect(afterRetry[0]).toMatchObject({ releaseId: 'share-parts', status: 'completed' })
    expect(Object.keys(afterRetry[0].progress)).toHaveLength(2)
    expect(await downloadCount()).toBe(0)
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('keeps a confirmed part and waits instead of downloading the whole film when a later part misses [spec: requests/cross-disk-instant-partial-miss]', async () => {
    await installIndexer(admin)
    const ws = await connectOnlineNode(admin)
    const deps = createDeps(runEnv)
    const seen = new Map<string, number>()
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway(seen),
      [SOURCE_KIND]: sourceGateway(() => [
        {
          id: 'cd1',
          path: 'Film 9002 (2026) CD1.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART1 }],
        },
        {
          id: 'cd2',
          path: 'Film 9002 (2026) CD2.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART2 }],
        },
      ]),
    }

    const twoPartShare = addonRelease(
      {
        protocol: 'cloudshare',
        provider: SOURCE_KIND,
        passcode: 'parts2-pin',
        tmdbid: '9002',
        size: '4000000000',
        seeders: '10',
      },
      { id: 'share-parts2', title: 'Film 9002 (2026) 1080p WEB-DL H.264', link: 'https://mock.test/s/share-parts2' },
    )

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname.startsWith('/anynab/')) {
        if (url.pathname === '/anynab/manifest') return Response.json(anynabManifest({ kinds: ['movie', 'tv'] }))
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(addonPage([twoPartShare]))
        return new Response(addonPage([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)

    await fulfilDueRequests(deps, runEnv, Date.now())
    const afterFirst = await transferRows()
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]).toMatchObject({ releaseId: 'share-parts2', status: 'failed' })
    expect(Object.keys(afterFirst[0].progress)).toHaveLength(1)
    expect(seen.get(MD5_PART1)).toBe(1)
    expect(await downloadCount()).toBe(0)
    const afterFirstRequest = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(afterFirstRequest.status).toBe('approved')

    held.add(MD5_PART2)
    await env.DB.prepare('UPDATE requests SET next_search_at = ? WHERE id = ?')
      .bind(Date.now() - 1, requestId)
      .run()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const afterRetry = await transferRows()
    expect(afterRetry[0]).toMatchObject({ releaseId: 'share-parts2', status: 'completed' })
    expect(Object.keys(afterRetry[0].progress)).toHaveLength(2)
    expect(seen.get(MD5_PART1)).toBe(1)
    expect(await downloadCount()).toBe(0)
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
    ws.close(1000, 'done')
  })
})

describe('a film request copies a share whose hashes the cache knows', () => {
  const CLOUD = (env as { CLOUD_ORIGIN?: string }).CLOUD_ORIGIN as string
  const LANDED = 'https://landed.mock.test/film'
  const SHA1 = '33'.repeat(20)
  const SIZE = 4 * 1024 ** 3
  const sent: { type: string; jobId?: string }[] = []
  const queueEnv = {
    ...runEnv,
    JOBS: { send: async (message: { type: string }) => void sent.push(message) },
  } as unknown as typeof runEnv
  let member: Session
  let cloud: ReturnType<typeof createFakeCloud>
  let isOutcomeLost = false
  let isRemovalRefused = false
  let landedSeed = 0
  let ws: WebSocket
  const stored = new Set<string>()

  const film = (offset: number, length: number, seed = 0) =>
    Uint8Array.from({ length }, (_, index) => (offset + index + seed) % 251)

  function deps() {
    const built = createDeps(queueEnv)
    built.storageGateways = {
      ...(built.storageGateways ?? {}),
      [TARGET_KIND]: {
        ...targetGateway(),
        lookedUpHashes: () => ['md5'],
        async createMultipartUpload(config, input) {
          const created = await targetGateway().createMultipartUpload(config, input)
          if (created.instant) stored.add(input.objectKey)
          return created
        },
        locateUpload: async (_config, objectKey) => (stored.has(objectKey) ? objectKey : null),
        createDownloadRequest: async () => ({ url: LANDED, headers: {} }),
        removeFile: async (_config, { objectKey }) => {
          if (isRemovalRefused) throw new Error('refused')
          stored.delete(objectKey)
        },
      },
      [SOURCE_KIND]: {
        ...sourceGateway(() => [
          {
            id: 'film',
            path: 'Film 9002 (2026) 1080p.mkv',
            sizeBytes: SIZE,
            digests: [{ algorithm: 'sha1', value: SHA1 }],
          },
        ]),
        shareDigests: ['sha1'],
        readShareRanges: async (_config, { ranges }) => ranges.map(({ offset, length }) => film(offset, length)),
      },
    }
    return built
  }

  beforeEach(async () => {
    held.clear()
    held.add(MD5_PART1)
    sent.length = 0
    stored.clear()
    isOutcomeLost = false
    isRemovalRefused = false
    landedSeed = 0
    cloud = createFakeCloud({ origin: CLOUD, hasHashCache: true })
    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.origin === CLOUD) {
        if (isOutcomeLost && url.pathname.includes('/outcomes/')) return new Response(null, { status: 503 })
        return cloud.handle(request)
      }
      if (request.url === LANDED) {
        const [, from, to] = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.get('range') ?? '') ?? []
        const offset = Number(from)
        return new Response(film(offset, Number(to) - offset + 1, landedSeed), {
          status: 206,
          headers: { 'Content-Range': `bytes ${from}-${to}/${SIZE}` },
        })
      }
      if (url.origin === INDEX && url.pathname !== '/anynab/manifest') {
        const isShare = url.searchParams.get('protocol') === 'cloudshare'
        return new Response(addonPage([isShare ? SHARE_GOOD : TORRENT_4K]))
      }
      return answer(input, init)
    })
    await addTmdbSource()
    await insertStorage({ id: TARGET_ID, name: '123 Pan', kind: TARGET_KIND, isDefault: true })
    await insertStorage({ id: SOURCE_ID, name: 'Quark', kind: SOURCE_KIND, isDefault: false })
    const admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
    await installIndexer(admin)
    const sync = async () => {
      const synced = await api('/api/license/syncs', admin, { method: 'POST' })
      expect(synced.status).toBe(201)
      return ((await synced.json()) as { license: { instanceId: string } }).license.instanceId
    }
    cloud.connect(await sync(), { id: 'acc_hashes', name: 'Hash household' })
    await sync()
    cloud.hashCache.reports.set('r1', {
      reportId: 'r1',
      accountId: 'acc_other',
      nodeThumbprint: 'node-key',
      size: SIZE,
      hashes: [
        { type: 'md5', value: MD5_PART1 },
        { type: 'sha1', value: SHA1 },
      ],
    })
    ws = await connectOnlineNode(admin)
  })

  afterEach(() => {
    ws.close(1000, 'done')
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const fulfil = async () => {
    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps(), queueEnv, Date.now())
    return (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
  }
  const deliver = (message: unknown) => {
    const batch = { messages: [{ id: 'm1', body: message, ack: vi.fn(), retry: vi.fn() }] }
    return worker.queue(batch as unknown as Parameters<typeof worker.queue>[0], queueEnv)
  }
  const outcomes = () => [...cloud.hashCache.lookUps.values()].flatMap((lookUp) => [...lookUp.outcomes])

  it('files it without a download and tells the cache, again later when the cache did not answer [spec: downloads/hash-cache/look-ups/outcome-reported]', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    isOutcomeLost = true
    expect(await fulfil()).toMatchObject({ status: 'completed' })
    expect(await downloadCount()).toBe(0)
    expect(stored.size).toBe(1)
    expect(outcomes()).toEqual([])

    isOutcomeLost = false
    const kept = await env.DB.prepare("SELECT id FROM jobs WHERE kind = 'event_delivery'").all<{ id: string }>()
    expect(kept.results).toHaveLength(1)
    const message = sent.find(({ jobId }) => jobId === kept.results[0].id)
    await deliver(message)
    expect(outcomes()).toEqual([
      [TARGET_KIND, { result: 'landing-passed', hashes: [{ type: 'md5', value: MD5_PART1 }] }],
    ])
  })

  it('downloads the torrent after a copy that was not the file', async () => {
    landedSeed = 1
    expect(await fulfil()).toMatchObject({ status: 'approved' })
    expect(stored.size).toBe(0)
    expect(outcomes()).toEqual([
      [TARGET_KIND, { result: 'landing-failed', hashes: [{ type: 'md5', value: MD5_PART1 }] }],
    ])
    expect(await downloadCount()).toBe(1)
  })

  it('keeps the removal of a wrong file for later when the drive refuses it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    landedSeed = 1
    isRemovalRefused = true
    expect(await fulfil()).toMatchObject({ status: 'approved' })
    expect(stored.size).toBe(1)
    expect(await downloadCount()).toBe(1)
    const kept = await env.DB.prepare("SELECT payload FROM jobs WHERE kind = 'event_delivery'").all<{
      payload: string
    }>()
    expect(kept.results.map(({ payload }) => JSON.parse(payload))).toEqual([
      expect.objectContaining({
        subscriber: 'storage.remove-rejected-file',
        event: expect.objectContaining({
          payload: expect.objectContaining({ storageId: TARGET_ID, objectKey: [...stored][0] }),
        }),
      }),
    ])
  })

  it('downloads the torrent when the cache does not answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    cloud.hashCache.setUnavailable(true)
    expect(await fulfil()).toMatchObject({ status: 'approved' })
    expect(await downloadCount()).toBe(1)

    const { siteSettings } = deps()
    const lookupsPausedUntil = expect.any(Number)
    expect(await siteSettings.get('hash_cache')).toEqual({ lookupsPausedUntil })
    await siteSettings.patch('hash_cache', { isReporting: false }, Date.now())
    expect(await siteSettings.get('hash_cache')).toEqual({ lookupsPausedUntil, isReporting: false })
  })
})
