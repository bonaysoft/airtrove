import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { jobHandlers } from '@server/job-handlers'
import { encryptConnectorPayload, runJob } from '@server/modules/platform'
import type { StorageScan } from '@shared/types/library'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileVideo, testLibrary } from './library-fixtures'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

beforeEach(seedProLicense)
afterEach(() => vi.unstubAllGlobals())

const S3_ORIGIN = 'https://s3.removal.test'
const testEnv = { ...env }

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

async function signIn(label: string, role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const name = `${label}-${crypto.randomUUID().slice(0, 8)}`
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, name, `${name}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, name, cookie: await sessionCookie(token) }
}

function escapeXml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function stubS3() {
  const objects = new Map<string, { size: number | null }>()
  const requests: Array<{ method: string; url: URL }> = []
  const otherRequests: string[] = []
  let deleteFailure: number | null = null
  const idOf = (bucket: string, key: string) => `${bucket}\u0000${key}`
  const parse = (url: URL) => {
    const [, bucket = '', ...rest] = url.pathname.split('/')
    return { bucket: decodeURIComponent(bucket), key: decodeURIComponent(rest.join('/')) }
  }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== S3_ORIGIN) {
      otherRequests.push(`${request.method} ${url.origin}${url.pathname}`)
      return new Response('unexpected upstream', { status: 500 })
    }
    requests.push({ method: request.method, url })
    const { bucket, key } = parse(url)
    if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const contents = [...objects]
        .flatMap(([id, value]) => {
          const [objectBucket, objectKey] = id.split('\u0000') as [string, string]
          return objectBucket === bucket && objectKey.startsWith(prefix)
            ? [`<Contents><Key>${escapeXml(objectKey)}</Key><Size>${value.size ?? 0}</Size></Contents>`]
            : []
        })
        .join('')
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`)
    }
    const stored = objects.get(idOf(bucket, key))
    if (request.method === 'HEAD') {
      if (!stored) return new Response(null, { status: 404 })
      return new Response(null, {
        status: 200,
        headers: stored.size === null ? {} : { 'Content-Length': String(stored.size) },
      })
    }
    if (request.method === 'DELETE') {
      if (deleteFailure !== null) return new Response('refused', { status: deleteFailure })
      if (!stored) return new Response(null, { status: 404 })
      objects.delete(idOf(bucket, key))
      return new Response(null, { status: 204 })
    }
    return new Response('unhandled S3 route', { status: 500 })
  })
  return {
    put(bucket: string, key: string, size: number | null) {
      objects.set(idOf(bucket, key), { size })
    },
    has(bucket: string, key: string) {
      return objects.has(idOf(bucket, key))
    },
    setDeleteFailure(status: number | null) {
      deleteFailure = status
    },
    requests,
    otherRequests,
  }
}

async function createGoogleDriveStorage(cookie: string, name: string, bucket: string) {
  const res = await apiFetch('/api/storages', {
    method: 'POST',
    cookie,
    body: JSON.stringify({
      name,
      kind: 'google_drive',
      endpoint: 'https://www.googleapis.com',
      bucket,
      credentials: { clientId: 'gd-client', clientSecret: 'gd-secret', refreshToken: 'gd-refresh' },
    }),
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string; name: string }
}

async function createStorage(
  cookie: string,
  input: { name?: string; bucket?: string; prefix?: string; endpoint?: string } = {},
) {
  const res = await apiFetch('/api/storages', {
    method: 'POST',
    cookie,
    body: JSON.stringify({
      name: input.name ?? 'Media S3',
      kind: 's3',
      endpoint: input.endpoint ?? S3_ORIGIN,
      bucket: input.bucket ?? 'media',
      prefix: input.prefix ?? 'library',
      isDefault: input.name === undefined,
      credentials: { accessKeyId: 'AKIA_REMOVAL', secretAccessKey: 'SECRET_REMOVAL' },
    }),
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string; name: string }
}

async function configureInstance() {
  const admin = await signIn('admin', 'admin')
  const source = await apiFetch('/api/media-sources', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      description: 'TMDB',
      kind: 'tmdb',
      connection: 'direct',
      credentials: { apiKey: 'tmdb-token' },
      options: { language: 'en-US' },
      enabled: true,
    }),
  })
  expect(source.status).toBe(201)
  const storage = await createStorage(admin.cookie)
  return { admin, storage }
}

async function runStorageScan(jobId: string) {
  const deps = createDeps(testEnv)
  for (let page = 0; page < 20; page += 1) {
    await runJob(deps, jobId, jobHandlers(testEnv, deps))
    const job = await deps.jobsRepo.get(jobId)
    if (job?.status !== 'queued') return
  }
  throw new Error('The storage scan did not finish.')
}

async function scanStorage(
  instance: Awaited<ReturnType<typeof configureInstance>>,
  mode: 'full' | 'incremental' = 'full',
) {
  const created = await app.fetch(
    new Request('https://app.test/api/storage-scans', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: instance.admin.cookie },
      body: JSON.stringify({ storageId: instance.storage.id, mode }),
    }),
    { ...testEnv, JOBS: { send: async () => undefined } },
  )
  expect(created.status).toBe(201)
  const scan = (await created.json()) as StorageScan
  await runStorageScan(scan.id)
  return (await (
    await apiFetch(`/api/storage-scans/${scan.id}`, { cookie: instance.admin.cookie })
  ).json()) as StorageScan
}

async function listedMovies(cookie: string) {
  const res = await apiFetch('/api/library/titles?kind=movie', { cookie })
  expect(res.status).toBe(200)
  return ((await res.json()) as { items: Array<{ mediaKey: string }> }).items.map((item) => item.mediaKey)
}

describe('removing one stored file together with its library entry', () => {
  it('A1 deletes exactly one stored object together with its library entry [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/F (2001)/F.mkv'
    const subtitle = 'library/Movies/F (2001)/F.srt'
    const backup = 'library/Movies/F (2001)/F.mkv.bak'
    stub.put('media', key, 6)
    stub.put('media', subtitle, 12)
    stub.put('media', backup, 7)
    const tmdbId = 741_001
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId,
      mediaType: 'movie',
      fileName: 'F.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'F' },
    })

    const removed = await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: instance.admin.cookie,
    })
    expect(removed.status).toBe(204)
    const deletes = stub.requests.filter((request) => request.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(decodeURIComponent(deletes[0]!.url.pathname)).toBe(`/media/${key}`)
    expect(deletes[0]!.url.search).toBe('')
    expect(stub.has('media', key)).toBe(false)
    expect(stub.has('media', subtitle)).toBe(true)
    expect(stub.has('media', backup)).toBe(true)

    expect(await listedMovies(instance.admin.cookie)).not.toContain(`tmdb:movie:${tmdbId}`)
    expect(
      (
        await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(404)
    const indexed = (await (
      await apiFetch(`/api/media-files?tmdbId=${tmdbId}&mediaType=movie`, { cookie: instance.admin.cookie })
    ).json()) as { items: unknown[] }
    expect(indexed.items).toEqual([])
  })

  it('A2 does not bring a removed file back on the next scan, while keep leaves the object [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/F (2001)/F.mkv'
    const subtitle = 'library/Movies/F (2001)/F.srt'
    const backup = 'library/Movies/F (2001)/F.mkv.bak'
    stub.put('media', key, 6)
    stub.put('media', subtitle, 12)
    stub.put('media', backup, 7)
    const tmdbId = 741_002
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId,
      mediaType: 'movie',
      fileName: 'F.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'F' },
    })
    expect(
      (
        await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)

    expect(await scanStorage(instance, 'full')).toMatchObject({ status: 'completed', addedCount: 0 })
    expect(await listedMovies(instance.admin.cookie)).not.toContain(`tmdb:movie:${tmdbId}`)

    const keptKey = 'library/Movies/K (2002)/K.mkv'
    stub.put('media', keptKey, 6)
    const kept = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_003,
      mediaType: 'movie',
      fileName: 'K.mkv',
      objectKey: keptKey,
      sizeBytes: 6,
      card: { title: 'K' },
    })
    const deletesBefore = stub.requests.filter((request) => request.method === 'DELETE').length
    expect(
      (
        await apiFetch(`/api/media-files/${kept.id}?storedObject=keep`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)
    expect(stub.has('media', keptKey)).toBe(true)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toHaveLength(deletesBefore)
  })

  it('A3 removes the entry when the storage no longer holds the object [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/Gone (2003)/Gone.mkv'
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_004,
      mediaType: 'movie',
      fileName: 'Gone.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Gone' },
    })
    const removed = await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: instance.admin.cookie,
    })
    expect(removed.status).toBe(204)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(file.id)).toBeNull()
  })

  it('A4 keeps the entry when the storage fails to delete, and removes it once the storage works [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/Fail (2004)/Fail.mkv'
    stub.put('media', key, 6)
    const tmdbId = 741_005
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId,
      mediaType: 'movie',
      fileName: 'Fail.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Fail' },
    })
    for (const status of [403, 500]) {
      stub.setDeleteFailure(status)
      const failed = await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
        method: 'DELETE',
        cookie: instance.admin.cookie,
      })
      expect(failed.status).toBe(502)
      expect(failed.headers.get('content-type')).toContain('application/problem+json')
      const problem = (await failed.json()) as { detail: string }
      expect(problem.detail).toContain('failed to delete the file')
      expect(await testLibrary().libraryCatalog.getFile(file.id)).not.toBeNull()
      expect(await listedMovies(instance.admin.cookie)).toContain(`tmdb:movie:${tmdbId}`)
    }
    stub.setDeleteFailure(null)
    expect(
      (
        await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)
    expect(await testLibrary().libraryCatalog.getFile(file.id)).toBeNull()
  })

  it('A5 refuses to delete an object whose size differs from the entry [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/Size (2005)/Size.mkv'
    stub.put('media', key, 7)
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_006,
      mediaType: 'movie',
      fileName: 'Size.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Size' },
    })
    const refused = await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: instance.admin.cookie,
    })
    expect(refused.status).toBe(409)
    const problem = (await refused.json()) as { detail: string }
    expect(problem.detail).toMatch(/scan the storage/iu)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(file.id)).not.toBeNull()
  })

  it('A6 refuses an object another storage entry also uses, even when that storage is disabled [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const second = await createStorage(instance.admin.cookie, { name: 'Second S3' })
    const key = 'library/Movies/Shared (2006)/Shared.mkv'
    stub.put('media', key, 6)
    const firstFile = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_007,
      mediaType: 'movie',
      fileName: 'Shared.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Shared' },
    })
    const secondFile = await fileVideo({
      storageId: second.id,
      tmdbId: 741_008,
      mediaType: 'movie',
      fileName: 'Shared.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Shared Two' },
    })
    const removeFirst = () =>
      apiFetch(`/api/media-files/${firstFile.id}?storedObject=delete`, {
        method: 'DELETE',
        cookie: instance.admin.cookie,
      })

    const shared = await removeFirst()
    expect(shared.status).toBe(409)
    const problem = (await shared.json()) as { detail: string }
    expect(problem.detail).toContain(second.name)
    expect(problem.detail).toMatch(/may hold this same file/iu)
    expect(problem.detail).toMatch(/same path/iu)
    expect(problem.detail).toMatch(/out first/iu)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(firstFile.id)).not.toBeNull()
    expect(await testLibrary().libraryCatalog.getFile(secondFile.id)).not.toBeNull()

    await env.DB.prepare('UPDATE storages SET is_enabled = 0 WHERE id = ?').bind(second.id).run()
    expect((await removeFirst()).status).toBe(409)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(firstFile.id)).not.toBeNull()

    expect(
      (
        await apiFetch(`/api/media-files/${secondFile.id}?storedObject=keep`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)
    expect(await testLibrary().libraryCatalog.getFile(secondFile.id)).toBeNull()
    expect(stub.has('media', key)).toBe(true)
    expect((await removeFirst()).status).toBe(204)
    expect(stub.has('media', key)).toBe(false)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toHaveLength(1)
  })

  it('A7 treats the same key in different buckets as different objects [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const other = await createStorage(instance.admin.cookie, { name: 'Other S3', bucket: 'other' })
    const key = 'library/Movies/Diff (2007)/Diff.mkv'
    stub.put('media', key, 6)
    stub.put('other', key, 6)
    const firstFile = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_009,
      mediaType: 'movie',
      fileName: 'Diff.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Diff' },
    })
    const secondFile = await fileVideo({
      storageId: other.id,
      tmdbId: 741_010,
      mediaType: 'movie',
      fileName: 'Diff.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Diff Two' },
    })
    expect(
      (
        await apiFetch(`/api/media-files/${firstFile.id}?storedObject=delete`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)
    expect(stub.has('media', key)).toBe(false)
    expect(stub.has('other', key)).toBe(true)
    expect(await testLibrary().libraryCatalog.getFile(firstFile.id)).toBeNull()
    expect(await testLibrary().libraryCatalog.getFile(secondFile.id)).not.toBeNull()
  })

  it('A8 refuses members and anonymous callers without touching the storage [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const member = await signIn('member', 'user')
    const key = 'library/Movies/Protected (2008)/Protected.mkv'
    stub.put('media', key, 6)
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_011,
      mediaType: 'movie',
      fileName: 'Protected.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Protected' },
    })
    expect(
      (
        await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
          method: 'DELETE',
          cookie: member.cookie,
        })
      ).status,
    ).toBe(403)
    expect((await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, { method: 'DELETE' })).status).toBe(401)
    expect(stub.requests).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(file.id)).not.toBeNull()
  })

  it('A9 validates the storedObject option and keeps the storage untouched for keep [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/Invalid (2009)/Invalid.mkv'
    const keepKey = 'library/Movies/Keep (2009)/Keep.mkv'
    stub.put('media', key, 6)
    stub.put('media', keepKey, 6)
    const invalid = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_012,
      mediaType: 'movie',
      fileName: 'Invalid.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Invalid' },
    })
    const kept = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_013,
      mediaType: 'movie',
      fileName: 'Keep.mkv',
      objectKey: keepKey,
      sizeBytes: 6,
      card: { title: 'Keep' },
    })
    expect(
      (
        await apiFetch(`/api/media-files/${invalid.id}?storedObject=yes`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(422)
    expect(await testLibrary().libraryCatalog.getFile(invalid.id)).not.toBeNull()
    expect(stub.requests).toEqual([])

    expect(
      (
        await apiFetch(`/api/media-files/${invalid.id}`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)
    expect(await testLibrary().libraryCatalog.getFile(invalid.id)).toBeNull()
    expect(stub.has('media', key)).toBe(true)
    expect(stub.requests).toEqual([])

    expect(
      (
        await apiFetch(`/api/media-files/${kept.id}?storedObject=keep`, {
          method: 'DELETE',
          cookie: instance.admin.cookie,
        })
      ).status,
    ).toBe(204)
    expect(await testLibrary().libraryCatalog.getFile(kept.id)).toBeNull()
    expect(stub.has('media', keepKey)).toBe(true)
    expect(stub.requests).toEqual([])
  })

  it('A10 refuses a storage kind that cannot delete a single file [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const admin = await signIn('admin', 'admin')
    const storageId = crypto.randomUUID()
    const now = Date.now()
    const sealed = await encryptConnectorPayload(env.connectorCredentialsSecret, { driveSession: 'test-token' })
    await env.DB.prepare(
      `INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, created_at, updated_at)
       VALUES (?, 'Drive 115', '115', 'https://115.com', '', ?, ?, ?)`,
    )
      .bind(storageId, sealed, now, now)
      .run()
    const file = await fileVideo({
      storageId,
      tmdbId: 741_014,
      mediaType: 'movie',
      fileName: 'Drive.mkv',
      objectKey: 'Drive.mkv',
      sizeBytes: 6,
      card: { title: 'Drive' },
    })
    const refused = await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: admin.cookie,
    })
    expect(refused.status).toBe(409)
    const problem = (await refused.json()) as { detail: string }
    expect(problem.detail).toContain('115')
    expect(stub.requests).toEqual([])
    expect(stub.otherRequests).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(file.id)).not.toBeNull()
  })

  it('A11 refuses a disabled storage and an unknown file id without a provider call [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const key = 'library/Movies/Disabled (2011)/Disabled.mkv'
    stub.put('media', key, 6)
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_015,
      mediaType: 'movie',
      fileName: 'Disabled.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Disabled' },
    })
    await env.DB.prepare('UPDATE storages SET is_enabled = 0 WHERE id = ?').bind(instance.storage.id).run()
    const disabled = await apiFetch(`/api/media-files/${file.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: instance.admin.cookie,
    })
    expect(disabled.status).toBe(409)
    expect(await testLibrary().libraryCatalog.getFile(file.id)).not.toBeNull()
    expect(stub.requests).toEqual([])

    const unknownId = crypto.randomUUID().replaceAll('-', '')
    const unknown = await apiFetch(`/api/media-files/${unknownId}?storedObject=delete`, {
      method: 'DELETE',
      cookie: instance.admin.cookie,
    })
    expect(unknown.status).toBe(404)
    expect(stub.requests).toEqual([])
  })

  it('A19 refuses nested Google Drive folders for the same file across storages [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const admin = await signIn('admin', 'admin')
    const first = await createGoogleDriveStorage(admin.cookie, 'Drive A', 'root-a')
    const second = await createGoogleDriveStorage(admin.cookie, 'Drive B', 'root-b')
    const third = await createGoogleDriveStorage(admin.cookie, 'Drive C', 'root-c')
    const firstKey = 'Movies/🎬 Film (2012)/Film.mkv'
    const secondKey = '🎬 Film (2012)/Film.mkv'
    const lookalikeKey = 'xMovies/🎬 Other/Other.mkv'
    const besideKey = 'Movies/🎬 Other/Other.mkv'
    const firstFile = await fileVideo({
      storageId: first.id,
      tmdbId: 741_016,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: firstKey,
      sizeBytes: 6,
      card: { title: 'Film A' },
    })
    const secondFile = await fileVideo({
      storageId: second.id,
      tmdbId: 741_017,
      mediaType: 'movie',
      fileName: 'Film.mkv',
      objectKey: secondKey,
      sizeBytes: 6,
      card: { title: 'Film B' },
    })
    await fileVideo({
      storageId: first.id,
      tmdbId: 741_018,
      mediaType: 'movie',
      fileName: 'Other.mkv',
      objectKey: besideKey,
      sizeBytes: 6,
      card: { title: 'Other A' },
    })
    await fileVideo({
      storageId: third.id,
      tmdbId: 741_019,
      mediaType: 'movie',
      fileName: 'Other.mkv',
      objectKey: lookalikeKey,
      sizeBytes: 6,
      card: { title: 'Other C' },
    })

    const removeFirst = await apiFetch(`/api/media-files/${firstFile.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: admin.cookie,
    })
    expect(removeFirst.status).toBe(409)
    const firstProblem = (await removeFirst.json()) as { detail: string }
    expect(firstProblem.detail).toContain(second.name)
    expect(stub.requests).toEqual([])
    expect(stub.otherRequests).toEqual([])

    const removeSecond = await apiFetch(`/api/media-files/${secondFile.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: admin.cookie,
    })
    expect(removeSecond.status).toBe(409)
    const secondProblem = (await removeSecond.json()) as { detail: string }
    expect(secondProblem.detail).toContain(first.name)
    expect(stub.requests).toEqual([])
    expect(stub.otherRequests).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(firstFile.id)).not.toBeNull()
    expect(await testLibrary().libraryCatalog.getFile(secondFile.id)).not.toBeNull()

    expect(await testLibrary().libraryCatalog.filesSharingObject([third.id], besideKey)).toEqual([])
    expect(await testLibrary().libraryCatalog.filesSharingObject([first.id], lookalikeKey)).toEqual([])
  })

  it('A23 refuses another storage in the same bucket under a different endpoint and prefix [spec: storages/stored-file-removed]', async () => {
    const stub = stubS3()
    const instance = await configureInstance()
    const mirror = await createStorage(instance.admin.cookie, {
      name: 'Mirror S3',
      bucket: 'media',
      prefix: 'library/Movies',
      endpoint: 'https://s3.mirror.test',
    })
    const key = 'library/Movies/Shared (2013)/Shared.mkv'
    stub.put('media', key, 6)
    const firstFile = await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 741_020,
      mediaType: 'movie',
      fileName: 'Shared.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Shared A' },
    })
    const secondFile = await fileVideo({
      storageId: mirror.id,
      tmdbId: 741_021,
      mediaType: 'movie',
      fileName: 'Shared.mkv',
      objectKey: key,
      sizeBytes: 6,
      card: { title: 'Shared B' },
    })
    const refused = await apiFetch(`/api/media-files/${firstFile.id}?storedObject=delete`, {
      method: 'DELETE',
      cookie: instance.admin.cookie,
    })
    expect(refused.status).toBe(409)
    const problem = (await refused.json()) as { detail: string }
    expect(problem.detail).toContain(mirror.name)
    expect(problem.detail).toMatch(/may hold this same file/iu)
    expect(problem.detail).toMatch(/same path/iu)
    expect(problem.detail).toMatch(/out first/iu)
    expect(stub.has('media', key)).toBe(true)
    expect(stub.requests.filter((request) => request.method === 'DELETE')).toEqual([])
    expect(await testLibrary().libraryCatalog.getFile(firstFile.id)).not.toBeNull()
    expect(await testLibrary().libraryCatalog.getFile(secondFile.id)).not.toBeNull()
  })
})
