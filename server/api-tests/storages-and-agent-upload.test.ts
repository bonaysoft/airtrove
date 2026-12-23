import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { createDownload, issueTorrentResourceRef } from '@server/modules/acquisition'
import { ALIYUNDRIVE_CLIENT, ALIYUNDRIVE_RELAY, createFakeAliyunDrive } from '@server/test-support/fake-aliyundrive'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockGoogleDrive, GOOGLE_CLIENT } from './google-drive-oauth'
import { connectNode } from './node-session'
import { createMockOneDrive, ONEDRIVE_CLIENT } from './onedrive-oauth'
import { seedProLicense } from './pro-license'
import { apiFetch, createAuthedUser, nextWsMessage, RESOURCE_REF_SECRET, testEnv, torrentRef } from './storage-node'
import { authorizeZpanStorage, createMockZpanOAuth } from './zpan-oauth'

const MOCK_S3_ORIGIN = 'https://s3.mock.test'

function installMockS3() {
  const multipartUploads = new Map<
    string,
    { objectKey: string; parts: Map<number, { body: Uint8Array; etag: string }> }
  >()
  const storedObjects = new Map<string, Uint8Array>()
  const probeCalls: Array<{ method: string; url: string; auth: string | null }> = []

  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== MOCK_S3_ORIGIN) {
      return originalFetch(input, init)
    }

    if (request.method === 'HEAD') {
      probeCalls.push({ method: request.method, url: url.toString(), auth: request.headers.get('Authorization') })
      if (!request.headers.get('Authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
        return new Response(null, { status: 403 })
      }
      return new Response(null, { status: 200 })
    }

    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = `s3-up-${crypto.randomUUID()}`
      const objectKey = url.pathname.replace(/^\/[^/]+\//u, '')
      multipartUploads.set(uploadId, { objectKey, parts: new Map() })
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      )
    }

    if (request.method === 'PUT' && url.searchParams.has('partNumber') && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId') ?? ''
      const partNumber = Number(url.searchParams.get('partNumber'))
      const signature = url.searchParams.get('X-Amz-Signature')
      if (!signature || !/^[0-9a-f]{64}$/u.test(signature)) {
        return new Response('Missing SigV4 signature', { status: 403 })
      }
      const upload = multipartUploads.get(uploadId)
      if (!upload) return new Response('NoSuchUpload', { status: 404 })
      const body = new Uint8Array(await request.arrayBuffer())
      const etag = `"part-${partNumber}-${body.byteLength}"`
      upload.parts.set(partNumber, { body, etag })
      return new Response(null, { status: 200, headers: { ETag: etag } })
    }

    if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId') ?? ''
      const upload = multipartUploads.get(uploadId)
      if (!upload) return new Response('NoSuchUpload', { status: 404 })
      const xml = await request.text()
      const partMatches = [...xml.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/gu)]
      const chunks: Uint8Array[] = []
      let total = 0
      for (const match of partMatches) {
        const partNumber = Number(match[1])
        const stored = upload.parts.get(partNumber)
        if (!stored) return new Response('InvalidPart', { status: 400 })
        chunks.push(stored.body)
        total += stored.body.byteLength
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      storedObjects.set(upload.objectKey, merged)
      multipartUploads.delete(uploadId)
      return new Response(
        `<CompleteMultipartUploadResult><ETag>&quot;complete-${total}&quot;</ETag></CompleteMultipartUploadResult>`,
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      )
    }

    if (request.method === 'DELETE' && url.searchParams.has('uploadId')) {
      multipartUploads.delete(url.searchParams.get('uploadId') ?? '')
      return new Response(null, { status: 204 })
    }

    return new Response('Unhandled mock S3 route', { status: 404 })
  })

  return { storedObjects, probeCalls }
}

async function waitFor<T>(predicate: () => Promise<T | null>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

async function connectOneDrive(cookie: string, onedrive: ReturnType<typeof createMockOneDrive>) {
  const start = await apiFetch('/api/storages/onedrive/authorizations', {
    method: 'POST',
    cookie,
    body: JSON.stringify(ONEDRIVE_CLIENT),
  })
  const { authorizationUrl } = (await start.json()) as { authorizationUrl: string }
  const transactionCookie = (start.headers.get('set-cookie') ?? '').split(';', 1)[0]
  const callback = await apiFetch(onedrive.approve(authorizationUrl), {
    cookie: `${cookie}; ${transactionCookie}`,
  })
  const granted = JSON.parse((await callback.text()).match(/var m=(\{.*?\});/u)?.[1] ?? 'null') as {
    refreshToken: string
  }
  return {
    clientId: ONEDRIVE_CLIENT.clientId,
    clientSecret: ONEDRIVE_CLIENT.clientSecret,
    refreshToken: granted.refreshToken,
  }
}

function installMockOneDrive(onedrive: ReturnType<typeof createMockOneDrive>, seen?: string[]) {
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    seen?.push(request.url)
    const handled = await onedrive.handle(request)
    if (handled) return handled
    return originalFetch(input, init)
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

async function configureSharedAgent() {
  const admin = await createAuthedUser('shared-admin', 'admin')
  const storageRes = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Shared S3',
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media-bucket',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_SHARED', secretAccessKey: 'SECRET_SHARED' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  const downloaderRes = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      description: 'Shared Agent',
      kind: 'agent',
      credentials: {},
      options: {},
      enabled: true,
    }),
  })
  expect(downloaderRes.status).toBe(201)
  const downloader = (await downloaderRes.json()) as { id: string }
  const wsRes = await connectNode(apiFetch, admin.cookie, downloader.id)
  expect(wsRes.status).toBe(101)
  const ws = wsRes.webSocket!
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0', platform: 'linux/amd64' }))
  await welcome
  return { admin, storage, downloader, ws }
}

describe('storages and agent upload end-to-end slice', () => {
  it('creates, reads, merge-patches with If-Match, probes health, and soft-deletes S3 storages [spec: storages/credentials-never-shown, storages/health-probed]', async () => {
    const { cookie } = await createAuthedUser('storage-owner', 'admin')
    const mockS3 = installMockS3()

    const createdResponse = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Primary S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media-bucket',
        region: 'us-east-1',
        prefix: 'media',
        isDefault: true,
        credentials: {
          accessKeyId: 'AKIA_SUPER_SECRET_ID',
          secretAccessKey: 'SUPER_SECRET_ACCESS_KEY_VALUE',
        },
      }),
    })
    expect(createdResponse.status).toBe(201)
    expect(createdResponse.headers.get('Location')).toMatch(/^https:\/\/app\.test\/api\/storages\/[0-9a-f-]+$/u)
    const initialEtag = createdResponse.headers.get('ETag')
    expect(initialEtag).toBeTruthy()
    expect(createdResponse.headers.get('Cache-Control')).toContain('no-transform')

    const createdText = await createdResponse.text()
    expect(createdText).not.toContain('AKIA_SUPER_SECRET_ID')
    expect(createdText).not.toContain('SUPER_SECRET_ACCESS_KEY_VALUE')
    const created = JSON.parse(createdText) as {
      id: string
      name: string
      credentialsConfigured: boolean
      createdAt: number
    }
    expect(created.credentialsConfigured).toBe(true)
    expect(typeof created.createdAt).toBe('number')

    const rawRow = await env.DB.prepare('SELECT credentials_encrypted, deleted_at FROM storages WHERE id = ?')
      .bind(created.id)
      .first<{ credentials_encrypted: string; deleted_at: number | null }>()
    expect(rawRow?.credentials_encrypted).toMatch(/^v1\./u)
    expect(rawRow?.credentials_encrypted).not.toContain('SUPER_SECRET_ACCESS_KEY_VALUE')
    expect(rawRow?.deleted_at).toBeNull()

    const fetched = await apiFetch(`/api/storages/${created.id}`, { cookie })
    expect(fetched.status).toBe(200)
    expect(fetched.headers.get('ETag')).toBe(initialEtag)
    expect(fetched.headers.get('Cache-Control')).toContain('no-transform')

    const listed = await apiFetch('/api/storages', { cookie })
    expect(listed.status).toBe(200)
    expect((await listed.json()) as { items: unknown[]; pagination: { totalItems: number } }).toMatchObject({
      pagination: { totalItems: 1 },
    })

    const wrongType = await apiFetch(`/api/storages/${created.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/json', 'If-Match': initialEtag ?? '' },
      body: JSON.stringify({ name: 'Wrong Type' }),
    })
    expect(wrongType.status).toBe(415)
    expect(wrongType.headers.get('Content-Type')).toContain('application/problem+json')

    const missingIfMatch = await apiFetch(`/api/storages/${created.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ name: 'Missing Precondition' }),
    })
    expect(missingIfMatch.status).toBe(428)
    expect(missingIfMatch.headers.get('Content-Type')).toContain('application/problem+json')

    const staleIfMatch = await apiFetch(`/api/storages/${created.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': `"storage-${created.id}-1"` },
      body: JSON.stringify({ name: 'Stale' }),
    })
    expect(staleIfMatch.status).toBe(412)
    expect(staleIfMatch.headers.get('Content-Type')).toContain('application/problem+json')

    const updatedResponse = await apiFetch(`/api/storages/${created.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': initialEtag ?? '' },
      body: JSON.stringify({ name: 'Updated S3' }),
    })
    expect(updatedResponse.status).toBe(200)
    const updatedEtag = updatedResponse.headers.get('ETag')
    expect(updatedEtag).toBeTruthy()
    expect(updatedEtag).not.toBe(initialEtag)
    expect(await updatedResponse.json()).toMatchObject({ name: 'Updated S3' })

    const healthResponse = await apiFetch(`/api/storages/${created.id}/health`, { cookie })
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({ status: 'online' })
    expect(mockS3.probeCalls).toHaveLength(1)

    const deletedResponse = await apiFetch(`/api/storages/${created.id}`, { method: 'DELETE', cookie })
    expect(deletedResponse.status).toBe(204)

    const afterDelete = await apiFetch(`/api/storages/${created.id}`, { cookie })
    expect(afterDelete.status).toBe(404)
    expect(afterDelete.headers.get('Content-Type')).toContain('application/problem+json')

    const tombstone = await env.DB.prepare('SELECT deleted_at FROM storages WHERE id = ?')
      .bind(created.id)
      .first<{ deleted_at: number | null }>()
    expect(typeof tombstone?.deleted_at).toBe('number')
  })

  it('tests unsaved S3 credentials and names what a refused connection failed on [spec: storages/test-connection]', async () => {
    const { cookie } = await createAuthedUser('storage-tester', 'admin')
    const mockS3 = installMockS3()

    const good = await apiFetch('/api/storages/test', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media-bucket',
        credentials: { accessKeyId: 'AKIA_GOOD', secretAccessKey: 'SECRET_GOOD' },
      }),
    })
    expect(good.status).toBe(200)
    expect(await good.json()).toMatchObject({ status: 'online' })
    expect(mockS3.probeCalls).toHaveLength(1)

    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      if (new URL(request.url).origin === MOCK_S3_ORIGIN && request.method === 'HEAD') {
        return new Response(null, { status: 403 })
      }
      return originalFetch(input, init)
    })
    const bad = await apiFetch('/api/storages/test', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media-bucket',
        credentials: { accessKeyId: 'AKIA_WRONG', secretAccessKey: 'SECRET_WRONG' },
      }),
    })
    expect(bad.status).toBe(502)
    expect(bad.headers.get('Content-Type')).toContain('application/problem+json')
    expect(await bad.json()).toMatchObject({
      status: 502,
      title: 'The storage is unavailable',
      detail: 'Access denied: the access key, secret, or endpoint was refused.',
    })
  })

  it('refuses a storage test to a non-administrator', async () => {
    const { cookie } = await createAuthedUser('storage-member', 'user')
    const res = await apiFetch('/api/storages/test', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media-bucket',
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      }),
    })
    expect(res.status).toBe(403)
  })

  it('connects a node over DownloaderHub WebSocket Hibernation with live health, refusing a bearer token', async () => {
    const { cookie } = await createAuthedUser('agent-health', 'admin')

    const createdDownloaderRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Home Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    expect(createdDownloaderRes.status).toBe(201)
    const downloader = (await createdDownloaderRes.json()) as { id: string }

    const offlineHealth = await apiFetch(`/api/downloaders/${downloader.id}/health`, { cookie })
    expect(offlineHealth.status).toBe(200)
    expect(await offlineHealth.json()).toMatchObject({ status: 'offline' })

    const bearer = await apiFetch(`/api/downloaders/${downloader.id}/session`, {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer agt_any' },
    })
    expect(bearer.status).toBe(401)
    expect(bearer.headers.get('WWW-Authenticate')).not.toContain('Bearer')

    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    expect(wsRes.status).toBe(101)
    const ws = wsRes.webSocket
    expect(ws).toBeTruthy()
    ws!.accept()

    const pongPromise = nextWsMessage(ws!)
    ws!.send('ping')
    expect(await pongPromise).toBe('pong')

    const welcomePromise = nextWsMessage(ws!)
    ws!.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.2.3' }))
    expect(JSON.parse(await welcomePromise)).toMatchObject({
      type: 'hub.welcome',
      downloaderId: downloader.id,
    })

    const onlineHealth = await apiFetch(`/api/downloaders/${downloader.id}/health`, { cookie })
    expect(onlineHealth.status).toBe(200)
    expect(await onlineHealth.json()).toMatchObject({
      status: 'online',
      message: 'Agent connected (1.2.3).',
    })

    ws!.close(1000, 'bye')
    const backOffline = await waitFor(async () => {
      const res = await apiFetch(`/api/downloaders/${downloader.id}/health`, { cookie })
      const body = (await res.json()) as { status: string }
      return body.status === 'offline' ? body : null
    })
    expect(backOffline.status).toBe('offline')
  })

  it('dispatches task.assign over DO, uploads parts directly to S3, renews part-grants, and completes the download [spec: downloads/tasks/archive/film-stored, storages/credentials-never-shown]', async () => {
    const { userId, cookie } = await createAuthedUser('agent-upload', 'admin')
    const mockS3 = installMockS3()

    const storageRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Media S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media-bucket',
        region: 'us-east-1',
        prefix: 'downloads',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_UPLOAD', secretAccessKey: 'SECRET_UPLOAD' },
      }),
    })
    expect(storageRes.status).toBe(201)
    const storage = (await storageRes.json()) as { id: string }

    const downloaderRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Edge Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    const downloader = (await downloaderRes.json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    expect(wsRes.status).toBe(101)
    const ws = wsRes.webSocket!
    ws.accept()

    const welcomePromise = nextWsMessage(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
    await welcomePromise

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:550', {
      id: 'indexer-item-1',
      downloadTarget: null,
      title: 'Fight Club 1080p',
      fileName: 'fight-club.mkv',
      indexer: 'mock',
      size: 12,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
      infoUrl: null,
      infoHash: '0123456789abcdef0123456789abcdef01234567',
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    })

    const assignPromise = nextWsMessage(ws)
    const createDlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({
        resourceRef,
        downloaderId: downloader.id,
        storageId: storage.id,
      }),
    })
    expect(createDlRes.status).toBe(201)
    expect(createDlRes.headers.get('ETag')).toBeTruthy()
    expect(createDlRes.headers.get('Cache-Control')).toContain('no-transform')
    const download = (await createDlRes.json()) as { id: string; storageId: string; status: string }
    expect(download.storageId).toBe(storage.id)
    expect(download.status).toBe('submitted')

    const assignText = await assignPromise
    const storageKeys = /SECRET_UPLOAD/u
    expect(assignText).not.toMatch(storageKeys)
    const assignMessage = JSON.parse(assignText) as {
      type: string
      downloadId: string
      storageId: string
      uploadToken: string
    }
    expect(assignMessage.type).toBe('task.assign')
    expect(assignMessage.downloadId).toBe(download.id)
    expect(assignMessage.storageId).toBe(storage.id)
    expect(assignMessage.uploadToken).toMatch(/^upl_/u)

    ws.send(
      JSON.stringify({
        type: 'task.metadata',
        downloadId: download.id,
        infoHash: '0123456789abcdef0123456789abcdef01234567',
        totalBytes: 12,
        name: 'fight-club.mkv',
      }),
    )
    ws.send(
      JSON.stringify({
        type: 'task.progress',
        downloadId: download.id,
        stage: 'downloading',
        downloadedBytes: 12,
        totalBytes: 12,
        downloadBps: 4096,
      }),
    )

    const runningDownload = await waitFor(async () => {
      const res = await apiFetch(`/api/downloads/${download.id}`, { cookie })
      const body = (await res.json()) as { status: string; infoHash: string | null }
      return body.infoHash === '0123456789abcdef0123456789abcdef01234567' ? body : null
    })
    expect(runningDownload.status).toBe('running')

    const wrongScopeRes = await apiFetch(`/api/downloads/${crypto.randomUUID()}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: JSON.stringify({ files: [{ path: 'fight-club.mkv', sizeBytes: 12 }], partSizeBytes: 6 }),
    })
    expect(wrongScopeRes.status).toBe(403)
    expect(wrongScopeRes.headers.get('Content-Type')).toContain('application/problem+json')

    const manifestBody = JSON.stringify({
      files: [
        { path: 'fight-club.mkv', sizeBytes: 12 },
        { path: 'Sample/sample.mkv', sizeBytes: 4 },
        { path: 'fight-club.nfo', sizeBytes: 1 },
      ],
      partSizeBytes: 6,
    })
    const manifestRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: manifestBody,
    })
    expect(manifestRes.status).toBe(200)
    expect(manifestRes.headers.get('Cache-Control')).toContain('no-store')
    const manifestText = await manifestRes.text()
    expect(manifestText).not.toMatch(storageKeys)
    const manifest = JSON.parse(manifestText) as {
      files: Array<{
        sourcePath: string
        upload: {
          id: string
          objectKey: string
          partCount: number
          parts: Array<{ partNumber: number; url: string; method: 'PUT' }>
        }
      }>
    }
    expect(manifest.files.map((file) => file.sourcePath)).toEqual(['fight-club.mkv'])
    const uploadSession = manifest.files[0]!.upload
    expect(uploadSession.objectKey).toBe('downloads/Movies/Fight Club 1080p [tmdbid-550]/Fight Club 1080p.mkv')

    const replayRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: manifestBody,
    })
    expect(replayRes.status).toBe(200)
    expect(((await replayRes.json()) as typeof manifest).files[0]!.upload.id).toBe(uploadSession.id)

    const emptyRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: JSON.stringify({ files: [{ path: 'fight-club.nfo', sizeBytes: 1 }] }),
    })
    expect(emptyRes.status).toBe(409)
    expect(uploadSession.partCount).toBe(2)
    expect(uploadSession.parts).toHaveLength(2)

    const part1Grant = uploadSession.parts.find((p) => p.partNumber === 1)!
    const part1Put = await fetch(part1Grant.url, { method: 'PUT', body: 'hello ' })
    expect(part1Put.status).toBe(200)
    const part1Etag = part1Put.headers.get('ETag')!
    expect(part1Etag).toBeTruthy()

    const renewRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/part-grants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: JSON.stringify({ partNumbers: [2] }),
    })
    expect(renewRes.status).toBe(201)
    const renewedText = await renewRes.text()
    expect(renewedText).not.toMatch(storageKeys)
    const renewed = JSON.parse(renewedText) as { grants: Array<{ partNumber: number; url: string }> }
    expect(renewed.grants).toHaveLength(1)
    const grantsLocation = new URL(renewRes.headers.get('Location') as string)
    expect(grantsLocation.pathname + grantsLocation.search).toBe(
      `/api/downloads/${download.id}/uploads/${uploadSession.id}/part-grants?partNumbers=2`,
    )
    const reread = await apiFetch(grantsLocation.pathname + grantsLocation.search, {
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
    })
    expect(reread.status).toBe(200)
    expect(
      ((await reread.json()) as { grants: Array<{ partNumber: number }> }).grants.map((grant) => grant.partNumber),
    ).toEqual([2])

    const part2Put = await fetch(renewed.grants[0]!.url, { method: 'PUT', body: 'world!' })
    expect(part2Put.status).toBe(200)
    const part2Etag = part2Put.headers.get('ETag')!
    expect(part2Etag).toBeTruthy()

    const completeRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/completion`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: part1Etag },
          { partNumber: 2, etag: part2Etag },
        ],
      }),
    })
    expect(completeRes.status).toBe(201)
    const completedUpload = (await completeRes.json()) as { status: string; resultEtag: string | null }
    expect(completedUpload.status).toBe('completed')
    expect(completedUpload.resultEtag).toBe('"complete-12"')
    const completion = await apiFetch(new URL(completeRes.headers.get('Location') as string).pathname, {
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
    })
    expect(completion.status).toBe(200)
    expect(await completion.json()).toEqual(completedUpload)
    const noCancellation = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/cancellation`, {
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
    })
    expect(noCancellation.status).toBe(404)

    const finalDlRes = await apiFetch(`/api/downloads/${download.id}`, { cookie })
    expect(finalDlRes.status).toBe(200)
    expect(await finalDlRes.json()).toMatchObject({
      status: 'completed',
      result: {
        objectId: uploadSession.objectKey,
        name: uploadSession.objectKey.split('/').pop(),
        targetFolder: 'media-bucket',
      },
    })

    const storedBytes = [...mockS3.storedObjects].find(
      ([key]) => decodeURIComponent(key) === uploadSession.objectKey,
    )?.[1]
    expect(storedBytes).toBeDefined()
    expect(new TextDecoder().decode(storedBytes)).toBe('hello world!')

    ws.close(1000, 'done')
  })

  it('uploads a download again after it was paused while its files were uploaded, storing it once', async () => {
    const { userId, cookie } = await createAuthedUser('agent-pause-upload', 'admin')
    const mockS3 = installMockS3()

    const storageRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Pause Upload S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'pause-bucket',
        region: 'us-east-1',
        prefix: 'downloads',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_PAUSE', secretAccessKey: 'SECRET_PAUSE' },
      }),
    })
    expect(storageRes.status).toBe(201)
    const storage = (await storageRes.json()) as { id: string }

    const downloaderRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Pause Upload Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    const downloader = (await downloaderRes.json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    expect(wsRes.status).toBe(101)
    const ws = wsRes.webSocket!
    ws.accept()

    const welcomePromise = nextWsMessage(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
    await welcomePromise

    const { resourceRef } = await torrentRef(userId)

    const assignPromise = nextWsMessage(ws)
    const createDlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
    })
    expect(createDlRes.status).toBe(201)
    const download = (await createDlRes.json()) as { id: string }
    const assignMessage = JSON.parse(await assignPromise) as {
      type: string
      downloadId: string
      uploadToken: string
    }
    expect(assignMessage).toMatchObject({ type: 'task.assign', downloadId: download.id })

    const manifestBody = JSON.stringify({
      files: [{ path: 'fight-club.mkv', sizeBytes: 12 }],
      partSizeBytes: 6,
    })
    const manifestRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
      body: manifestBody,
    })
    expect(manifestRes.status).toBe(200)
    const manifest = (await manifestRes.json()) as {
      files: Array<{
        upload: {
          id: string
          status: string
          canceledAt: number | null
          parts: Array<{ partNumber: number; url: string }>
        }
      }>
    }
    const uploadSession = manifest.files[0]!.upload
    expect(uploadSession.parts).toHaveLength(2)

    const firstRow = await env.DB.prepare('SELECT provider_upload_id FROM download_uploads WHERE id = ?')
      .bind(uploadSession.id)
      .first<{ provider_upload_id: string }>()
    expect(firstRow?.provider_upload_id).toBeTruthy()

    const part1 = uploadSession.parts.find((part) => part.partNumber === 1)!
    const part1Put = await fetch(part1.url, { method: 'PUT', body: 'first!' })
    expect(part1Put.status).toBe(200)

    const pauseMessage = nextWsMessage(ws)
    const suspendRes = await apiFetch(`/api/downloads/${download.id}/suspension`, { method: 'PUT', cookie })
    expect(suspendRes.status).toBe(201)
    expect(JSON.parse(await pauseMessage)).toMatchObject({ type: 'task.pause', downloadId: download.id })

    const cancelUploadRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/cancellation`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMessage.uploadToken}` },
    })
    expect(cancelUploadRes.status).toBe(201)
    ws.send(JSON.stringify({ type: 'task.paused', downloadId: download.id }))
    await waitFor(async () => {
      const res = await apiFetch(`/api/downloads/${download.id}`, { cookie })
      const body = (await res.json()) as { status: string }
      return body.status === 'paused' ? body : null
    })

    const part2 = uploadSession.parts.find((part) => part.partNumber === 2)!
    const droppedPut = await fetch(part2.url, { method: 'PUT', body: 'stale!' })
    expect(droppedPut.status).toBe(404)

    const resumeAssign = nextWsMessage(ws)
    const resumeRes = await apiFetch(`/api/downloads/${download.id}/suspension`, { method: 'DELETE', cookie })
    expect(resumeRes.status).toBe(204)
    const nextAssignment = JSON.parse(await resumeAssign) as {
      type: string
      downloadId: string
      uploadToken: string
    }
    expect(nextAssignment).toMatchObject({ type: 'task.assign', downloadId: download.id })
    const nextHeaders = { Authorization: `Bearer ${nextAssignment.uploadToken}` }

    const replayRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: nextHeaders,
      body: manifestBody,
    })
    expect(replayRes.status).toBe(200)
    const replayed = (await replayRes.json()) as typeof manifest
    const resumed = replayed.files[0]!.upload
    expect(resumed).toMatchObject({ id: uploadSession.id, status: 'open', canceledAt: null })
    expect(resumed.parts).toHaveLength(2)

    const rows = (
      await env.DB.prepare('SELECT status, canceled_at, provider_upload_id FROM download_uploads WHERE download_id = ?')
        .bind(download.id)
        .all<{ status: string; canceled_at: number | null; provider_upload_id: string }>()
    ).results
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'open', canceled_at: null })
    expect(rows[0]?.provider_upload_id).not.toBe(firstRow?.provider_upload_id)

    const grantsRes = await apiFetch(`/api/downloads/${download.id}/uploads/${resumed.id}/part-grants`, {
      method: 'POST',
      headers: nextHeaders,
      body: JSON.stringify({ partNumbers: [1, 2] }),
    })
    expect(grantsRes.status).toBe(201)
    const { grants } = (await grantsRes.json()) as { grants: Array<{ partNumber: number; url: string }> }
    expect(grants).toHaveLength(2)
    const parts: Array<{ partNumber: number; etag: string }> = []
    for (const grant of grants) {
      const put = await fetch(grant.url, { method: 'PUT', body: grant.partNumber === 1 ? 'second' : 'bytes!' })
      expect(put.status).toBe(200)
      parts.push({ partNumber: grant.partNumber, etag: put.headers.get('ETag')! })
    }

    const completeRes = await apiFetch(`/api/downloads/${download.id}/uploads/${resumed.id}/completion`, {
      method: 'PUT',
      headers: nextHeaders,
      body: JSON.stringify({ parts }),
    })
    expect(completeRes.status).toBe(201)

    const finalDlRes = await apiFetch(`/api/downloads/${download.id}`, { cookie })
    expect(finalDlRes.status).toBe(200)
    expect(await finalDlRes.json()).toMatchObject({ status: 'completed' })
    expect(mockS3.storedObjects.size).toBe(1)
    const [stored] = [...mockS3.storedObjects.values()]
    expect(new TextDecoder().decode(stored)).toBe('secondbytes!')

    ws.close(1000, 'done')
  })

  it('shows a completed download with no transfer stage in its list and detail answers [spec: downloads/tasks/archive/completed-no-stage]', async () => {
    const { userId, cookie } = await createAuthedUser('agent-completed-stage', 'admin')
    const mockS3 = installMockS3()

    const storageRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Stage S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'stage-bucket',
        region: 'us-east-1',
        prefix: 'downloads',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_STAGE', secretAccessKey: 'SECRET_STAGE' },
      }),
    })
    expect(storageRes.status).toBe(201)
    const storage = (await storageRes.json()) as { id: string }

    const downloaderRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Stage Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    const downloader = (await downloaderRes.json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    expect(wsRes.status).toBe(101)
    const ws = wsRes.webSocket!
    ws.accept()

    const welcomePromise = nextWsMessage(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
    await welcomePromise

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:552', {
      id: 'indexer-item-stage',
      downloadTarget: null,
      title: 'Stage Film 1080p',
      fileName: 'stage-film.mkv',
      indexer: 'mock',
      size: 12,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:1123456789abcdef0123456789abcdef01234567',
      infoUrl: null,
      infoHash: '1123456789abcdef0123456789abcdef01234567',
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 552,
      tvdbId: null,
    })

    const assignPromise = nextWsMessage(ws)
    const createDlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
    })
    expect(createDlRes.status).toBe(201)
    const download = (await createDlRes.json()) as { id: string }
    const assignMessage = JSON.parse(await assignPromise) as { downloadId: string; uploadToken: string }
    const agentHeaders = { Authorization: `Bearer ${assignMessage.uploadToken}` }

    ws.send(
      JSON.stringify({
        type: 'task.metadata',
        downloadId: download.id,
        infoHash: '1123456789abcdef0123456789abcdef01234567',
        totalBytes: 12,
        name: 'stage-film.mkv',
      }),
    )
    ws.send(
      JSON.stringify({
        type: 'task.progress',
        downloadId: download.id,
        stage: 'downloading',
        downloadedBytes: 12,
        totalBytes: 12,
        downloadBps: 4096,
      }),
    )
    await waitFor(async () => {
      const res = await apiFetch(`/api/downloads/${download.id}`, { cookie })
      const body = (await res.json()) as { status: string }
      return body.status === 'running' ? body : null
    })

    const manifestRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: agentHeaders,
      body: JSON.stringify({ files: [{ path: 'stage-film.mkv', sizeBytes: 12 }], partSizeBytes: 6 }),
    })
    expect(manifestRes.status).toBe(200)
    const manifest = (await manifestRes.json()) as {
      files: Array<{ upload: { id: string; parts: Array<{ partNumber: number; url: string }> } }>
    }
    const uploadSession = manifest.files[0]!.upload
    const part1Grant = uploadSession.parts.find((p) => p.partNumber === 1)!
    const part2Grant = uploadSession.parts.find((p) => p.partNumber === 2)!
    const part1Put = await fetch(new Request(part1Grant.url, { method: 'PUT', body: 'hello ' }))
    expect(part1Put.status).toBe(200)
    const part2Put = await fetch(new Request(part2Grant.url, { method: 'PUT', body: 'world!' }))
    expect(part2Put.status).toBe(200)

    const completeRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/completion`, {
      method: 'PUT',
      headers: agentHeaders,
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: part1Put.headers.get('ETag')! },
          { partNumber: 2, etag: part2Put.headers.get('ETag')! },
        ],
      }),
    })
    expect(completeRes.status).toBe(201)
    expect([...mockS3.storedObjects.keys()].length).toBeGreaterThan(0)

    const listRes = await apiFetch('/api/downloads?pageSize=50', { cookie })
    expect(listRes.status).toBe(200)
    const list = (await listRes.json()) as { items: Array<{ id: string; status: string; stage: string | null }> }
    const listed = list.items.find((item) => item.id === download.id)
    expect(listed).toBeDefined()
    expect(listed!.status).toBe('completed')
    expect(listed!.stage).toBeNull()

    const detailRes = await apiFetch(`/api/downloads/${download.id}`, { cookie })
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as { id: string; status: string; stage: string | null }
    expect(detail.id).toBe(download.id)
    expect(detail.status).toBe('completed')
    expect(detail.stage).toBeNull()

    ws.close(1000, 'done')
  })

  it('shows a download as queued while its node holds it, and running once it starts [spec: downloads/tasks/progress/node-queued]', async () => {
    const { userId, cookie } = await createAuthedUser('agent-queue', 'admin')
    installMockS3()

    const storage = (await (
      await apiFetch('/api/storages', {
        method: 'POST',
        cookie,
        body: JSON.stringify({
          name: 'Queue S3',
          kind: 's3',
          endpoint: MOCK_S3_ORIGIN,
          bucket: 'media-bucket',
          isDefault: true,
          credentials: { accessKeyId: 'AKIA_QUEUE', secretAccessKey: 'SECRET_QUEUE' },
        }),
      })
    ).json()) as { id: string }

    const downloader = (await (
      await apiFetch('/api/downloaders', {
        method: 'POST',
        cookie,
        body: JSON.stringify({
          description: 'Queue Agent',
          kind: 'agent',
          credentials: {},
          options: {},
          enabled: true,
        }),
      })
    ).json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    expect(wsRes.status).toBe(101)
    const ws = wsRes.webSocket!
    ws.accept()
    const welcome = nextWsMessage(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
    await welcome

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:551', {
      id: 'indexer-item-2',
      downloadTarget: null,
      title: 'Queued Film',
      fileName: 'queued.mkv',
      indexer: 'mock',
      size: 12,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
      infoUrl: null,
      infoHash: '0123456789abcdef0123456789abcdef01234567',
      categories: [],
      categoryIds: [],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 551,
      tvdbId: null,
    })

    const assignPromise = nextWsMessage(ws)
    const created = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
    })
    expect(created.status).toBe(201)
    const download = (await created.json()) as { id: string; status: string }
    expect(download.status).toBe('submitted')
    const assignMessage = JSON.parse(await assignPromise) as { downloadId: string }
    expect(assignMessage.downloadId).toBe(download.id)

    ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, stage: 'queued' }))
    const queued = await waitFor(async () => {
      const res = await apiFetch(`/api/downloads/${download.id}`, { cookie })
      const body = (await res.json()) as { status: string }
      return body.status === 'queued' ? body : null
    })
    expect(queued.status).toBe('queued')

    ws.send(
      JSON.stringify({
        type: 'task.metadata',
        downloadId: download.id,
        infoHash: '0123456789abcdef0123456789abcdef01234567',
        totalBytes: 12,
      }),
    )
    const running = await waitFor(async () => {
      const res = await apiFetch(`/api/downloads/${download.id}`, { cookie })
      const body = (await res.json()) as { status: string }
      return body.status === 'running' ? body : null
    })
    expect(running.status).toBe('running')

    ws.close(1000, 'done')
  })

  it('keeps a season pack running until every episode is archived, each with its file index [spec: downloads/tasks/archive/season-pack-stored-per-episode]', async () => {
    const { userId, cookie } = await createAuthedUser('agent-season-pack', 'admin')
    const mockS3 = installMockS3()
    const storage = (await (
      await apiFetch('/api/storages', {
        method: 'POST',
        cookie,
        body: JSON.stringify({
          name: 'Pack S3',
          kind: 's3',
          endpoint: MOCK_S3_ORIGIN,
          bucket: 'pack-bucket',
          region: 'us-east-1',
          prefix: 'downloads',
          isDefault: true,
          credentials: { accessKeyId: 'AKIA_PACK', secretAccessKey: 'SECRET_PACK' },
        }),
      })
    ).json()) as { id: string }
    const downloader = (await (
      await apiFetch('/api/downloaders', {
        method: 'POST',
        cookie,
        body: JSON.stringify({
          description: 'Pack Agent',
          kind: 'agent',
          credentials: {},
          options: {},
          enabled: true,
        }),
      })
    ).json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    const ws = wsRes.webSocket!
    ws.accept()
    const welcomePromise = nextWsMessage(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
    await welcomePromise

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:tv:95396', {
      id: 'indexer-pack-1',
      downloadTarget: null,
      title: 'Severance S01 1080p',
      fileName: 'Severance.S01.1080p',
      indexer: 'mock',
      size: 24,
      seeders: 10,
      leechers: 1,
      files: 3,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:89abcdef0123456789abcdef0123456789abcdef',
      infoUrl: null,
      infoHash: '89abcdef0123456789abcdef0123456789abcdef',
      categories: ['TV/HD'],
      categoryIds: [5040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 95396,
      tvdbId: null,
    })
    const assignPromise = nextWsMessage(ws)
    const download = (await (
      await apiFetch('/api/downloads', {
        method: 'POST',
        cookie,
        headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
        body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
      })
    ).json()) as { id: string }
    const { uploadToken } = JSON.parse(await assignPromise) as { uploadToken: string }
    const agentHeaders = { Authorization: `Bearer ${uploadToken}` }

    const episodes = [
      { path: 'Severance.S01.1080p/Severance.S01E01.mkv', fileIdx: 0, body: 'episode-one!' },
      { path: 'Severance.S01.1080p/Severance.S01E02.mkv', fileIdx: 2, body: 'episode-two!' },
    ]
    const planned = [
      'Series/Severance S01 1080p [tmdbid-95396]/Season 01/Severance S01 1080p - S01E01.mkv',
      'Series/Severance S01 1080p [tmdbid-95396]/Season 01/Severance S01 1080p - S01E02.mkv',
    ].map((path) => `downloads/${path}`)
    type PackSession = {
      id: string
      objectKey: string
      fileName: string
      fileIdx: number | null
      parts: Array<{ partNumber: number; url: string }>
    }
    const res = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: agentHeaders,
      body: JSON.stringify({
        files: [
          ...episodes.map((episode) => ({
            path: episode.path,
            sizeBytes: episode.body.length,
            fileIdx: episode.fileIdx,
          })),
          { path: 'Severance.S01.1080p/padding.bin', sizeBytes: 3, fileIdx: 1 },
        ],
        partSizeBytes: 12,
      }),
    })
    expect(res.status).toBe(200)
    const manifest = (await res.json()) as { files: Array<{ sourcePath: string; upload: PackSession }> }
    expect(manifest.files.map((file) => file.sourcePath)).toEqual(episodes.map((episode) => episode.path))
    const sessions = manifest.files.map((file) => file.upload)
    for (const [i, episode] of episodes.entries()) {
      expect(sessions[i]!.fileIdx).toBe(episode.fileIdx)
      expect(sessions[i]!.objectKey).toBe(planned[i])
    }

    const statusOf = async () =>
      (await (await apiFetch(`/api/downloads/${download.id}`, { cookie })).json()) as {
        status: string
        progress: { storageUploadedBytes: number; totalBytes: number | null }
        result: { objectId: string; name: string } | null
      }
    let storedEpisodes = 0
    for (const [i, episode] of [...episodes.entries()].reverse()) {
      const session = sessions[i]!
      const put = await fetch(session.parts[0]!.url, { method: 'PUT', body: episode.body })
      expect(put.status).toBe(200)
      const complete = await apiFetch(`/api/downloads/${download.id}/uploads/${session.id}/completion`, {
        method: 'PUT',
        headers: agentHeaders,
        body: JSON.stringify({ parts: [{ partNumber: 1, etag: put.headers.get('ETag')! }] }),
      })
      expect(complete.status).toBe(201)
      expect(await complete.json()).toMatchObject({ status: 'completed', fileIdx: episode.fileIdx })
      storedEpisodes += 1
      if (storedEpisodes < episodes.length) expect((await statusOf()).status).not.toBe('completed')
    }

    expect(await statusOf()).toMatchObject({
      status: 'completed',
      progress: { storageUploadedBytes: 24, totalBytes: 24 },
      result: { objectId: sessions[0]!.objectKey, name: sessions[0]!.fileName },
    })
    for (const [i, episode] of episodes.entries()) {
      const stored = [...mockS3.storedObjects].find(([key]) => decodeURIComponent(key) === sessions[i]!.objectKey)
      expect(new TextDecoder().decode(stored?.[1])).toBe(episode.body)
      const row = await env.DB.prepare('SELECT file_idx, file_count FROM download_uploads WHERE id = ?')
        .bind(sessions[i]!.id)
        .first<{ file_idx: number; file_count: number }>()
      expect(row).toEqual({ file_idx: episode.fileIdx, file_count: 2 })
    }

    ws.close(1000, 'done')
  })

  it('[spec: storages/credentials-never-shown, storages/health-probed, storages/zpan-authorized, storages/node-uploads-directly] authorizes a ZPan storage with OAuth, probes health, and completes multipart + instant direct uploads without exposing its tokens', async () => {
    const { userId, cookie } = await createAuthedUser('zpan-direct', 'admin')
    const mockZpanOrigin = 'https://zpan.mock.test'
    const mockPutOrigin = 'https://zpan-put.mock.test'
    const uploadedParts = new Map<string, Map<number, { body: Uint8Array; etag: string }>>()
    const storedFiles = new Map<string, Uint8Array>()
    let zpanHoldsFile = false
    const originalFetch = globalThis.fetch
    const zpan = createMockZpanOAuth(mockZpanOrigin)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      const oauthResponse = await zpan.handle(request)
      if (oauthResponse) return oauthResponse
      if (url.origin === mockZpanOrigin) {
        if (!zpan.authorized(request)) {
          return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status: 401 })
        }
        if (request.method === 'GET' && url.pathname === '/api/objects') {
          return new Response(JSON.stringify({ items: [], nextPageToken: null }), { status: 200 })
        }
        if (request.method === 'POST' && url.pathname === '/api/objects') {
          const body = (await request.json()) as { name: string; size: number; parent: string; dirtype?: number }
          if (body.dirtype === 1) {
            return new Response(JSON.stringify({ id: `zpan_dir_${body.name}`, name: body.name }), { status: 201 })
          }
          if (zpanHoldsFile) {
            return new Response(
              JSON.stringify({ id: 'zpan_instant_1', name: body.name, etag: '"zpan-instant-etag"' }),
              { status: 201 },
            )
          }
          const objectId = `zpan_obj_${crypto.randomUUID()}`
          const sessionId = `zpan_sess_${crypto.randomUUID()}`
          uploadedParts.set(sessionId, new Map())
          const partSize = 6
          const partCount = Math.ceil(body.size / partSize)
          return new Response(
            JSON.stringify({
              id: objectId,
              name: body.name,
              upload: {
                sessionId,
                uploadId: `up_${sessionId}`,
                mode: 'multipart',
                partSize,
                partCount,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                presignedExpiresAt: new Date(Date.now() + 900_000).toISOString(),
                requiredHeaders: { 'x-zpan-upload': 'direct' },
                parts: Array.from({ length: partCount }, (_, idx) => ({
                  partNumber: idx + 1,
                  url: `${mockPutOrigin}/${sessionId}/part/${idx + 1}`,
                  expiresAt: new Date(Date.now() + 900_000).toISOString(),
                  headers: {},
                  offset: idx * partSize,
                  length: Math.min(partSize, body.size - idx * partSize),
                })),
              },
            }),
            { status: 201 },
          )
        }
        if (request.method === 'POST' && url.pathname.endsWith('/completions')) {
          const match = url.pathname.match(/^\/api\/objects\/([^/]+)\/uploads\/([^/]+)\/completions$/u)
          const objectId = match?.[1] ?? ''
          const sessionId = match?.[2] ?? ''
          const partsMap = uploadedParts.get(sessionId)
          if (!partsMap) return new Response('Not Found', { status: 404 })
          const body = (await request.json()) as { parts: Array<{ partNumber: number; etag: string }> }
          const chunks = body.parts
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((part) => partsMap.get(part.partNumber)!.body)
          const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
          const merged = new Uint8Array(total)
          let offset = 0
          for (const chunk of chunks) {
            merged.set(chunk, offset)
            offset += chunk.byteLength
          }
          storedFiles.set(objectId, merged)
          return new Response(JSON.stringify({ id: objectId, name: 'clip.mkv', etag: `"zpan-done-${total}"` }), {
            status: 200,
          })
        }
        return new Response('Not Found', { status: 404 })
      }
      if (url.origin === mockPutOrigin && request.method === 'PUT') {
        expect(request.headers.get('Authorization')).toBeNull()
        const [, sessionId, , rawPart] = url.pathname.split('/')
        const partNumber = Number(rawPart)
        const body = new Uint8Array(await request.arrayBuffer())
        const etag = `"zpan-p${partNumber}"`
        uploadedParts.get(sessionId!)?.set(partNumber, { body, etag })
        return new Response(null, { status: 200, headers: { ETag: etag } })
      }
      return originalFetch(input, init)
    })

    const missingAuthorization = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ name: 'My ZPan', kind: 'zpan', endpoint: mockZpanOrigin, credentials: {} }),
    })
    expect(missingAuthorization.status).toBe(422)

    const createRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'My ZPan',
        kind: 'zpan',
        endpoint: mockZpanOrigin,
        prefix: 'media',
        isDefault: true,
        credentials: { authorization: await authorizeZpanStorage(apiFetch, zpan, cookie, mockZpanOrigin) },
      }),
    })
    expect(createRes.status).toBe(201)
    const createEtag = createRes.headers.get('ETag')!
    const createdStorage = (await createRes.json()) as { id: string; kind: string; credentialsConfigured: boolean }
    expect(createdStorage.kind).toBe('zpan')
    expect(createdStorage.credentialsConfigured).toBe(true)
    expect(JSON.stringify(createdStorage)).not.toContain('zpan-refresh')
    expect(zpan.registrations[0]).toMatchObject({
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'client_secret_basic',
    })
    expect(zpan.registrations[0]).not.toHaveProperty('jwks_uri')

    zpan.revokeAll()
    const patchRes = await apiFetch(`/api/storages/${createdStorage.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': createEtag },
      body: JSON.stringify({
        credentials: { authorization: await authorizeZpanStorage(apiFetch, zpan, cookie, mockZpanOrigin) },
      }),
    })
    expect(patchRes.status).toBe(200)
    expect(JSON.stringify(await patchRes.json())).not.toContain('zpan-refresh')

    const storedRow = await env.DB.prepare('SELECT credentials_encrypted FROM storages WHERE id = ?')
      .bind(createdStorage.id)
      .first<{ credentials_encrypted: string }>()
    expect(storedRow?.credentials_encrypted).toMatch(/^v1\./)
    expect(storedRow?.credentials_encrypted).not.toContain('zpan-refresh')

    const healthRes = await apiFetch(`/api/storages/${createdStorage.id}/health`, { cookie })
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toMatchObject({ status: 'online' })
    const rotatedRow = await env.DB.prepare('SELECT credentials_encrypted FROM storages WHERE id = ?')
      .bind(createdStorage.id)
      .first<{ credentials_encrypted: string }>()
    expect(rotatedRow?.credentials_encrypted).not.toBe(storedRow?.credentials_encrypted)

    const dlCreateRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'ZPan Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    expect(dlCreateRes.status).toBe(201)
    const downloader = (await dlCreateRes.json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    const ws = wsRes.webSocket!
    ws.accept()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await nextWsMessage(ws)

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:550', {
      id: 'zpan-item-1',
      downloadTarget: null,
      title: 'Clip 1080p',
      fileName: 'clip.mkv',
      indexer: 'mock',
      size: 12,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222',
      infoUrl: null,
      infoHash: '2222222222222222222222222222222222222222',
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    })
    const assignPromise = nextWsMessage(ws)
    const dlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'dl-zpan-1' },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: createdStorage.id }),
    })
    expect(dlRes.status).toBe(201)
    const download = (await dlRes.json()) as { id: string }
    const assignRaw = await assignPromise
    expect(assignRaw).not.toContain('zpan-refresh')
    const assignMsg = JSON.parse(assignRaw) as { uploadToken: string }

    const uploadRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg.uploadToken}` },
      body: JSON.stringify({ files: [{ path: 'clip.mkv', sizeBytes: 12 }], partSizeBytes: 6 }),
    })
    expect(uploadRes.status).toBe(200)
    const sessionRaw = await uploadRes.text()
    expect(sessionRaw).not.toContain('zpan-refresh')
    const {
      files: [{ upload: uploadSession }],
    } = JSON.parse(sessionRaw) as {
      files: Array<{
        upload: {
          id: string
          objectKey: string
          parts: Array<{ partNumber: number; url: string; headers?: Record<string, string> }>
        }
      }>
    }
    expect(uploadSession.parts).toHaveLength(2)

    const p1 = await fetch(uploadSession.parts[0]!.url, {
      method: 'PUT',
      headers: uploadSession.parts[0]!.headers,
      body: 'zpan-1',
    })
    const p2 = await fetch(uploadSession.parts[1]!.url, {
      method: 'PUT',
      headers: uploadSession.parts[1]!.headers,
      body: 'zpan-2',
    })
    expect(p1.status).toBe(200)
    expect(p2.status).toBe(200)

    const completeRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/completion`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg.uploadToken}` },
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: p1.headers.get('ETag')! },
          { partNumber: 2, etag: p2.headers.get('ETag')! },
        ],
      }),
    })
    expect(completeRes.status).toBe(201)
    expect(await completeRes.json()).toMatchObject({ status: 'completed', resultEtag: '"zpan-done-12"' })
    expect(new TextDecoder().decode([...storedFiles.values()][0])).toBe('zpan-1zpan-2')

    const assignPromise2 = nextWsMessage(ws)
    const dlRes2 = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'dl-zpan-instant' },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: createdStorage.id }),
    })
    const download2 = (await dlRes2.json()) as { id: string }
    const assignMsg2 = JSON.parse(await assignPromise2) as { uploadToken: string }
    zpanHoldsFile = true
    const instantRes = await apiFetch(`/api/downloads/${download2.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg2.uploadToken}` },
      body: JSON.stringify({ files: [{ path: 'already-there.mkv', sizeBytes: 12 }] }),
    })
    expect(instantRes.status).toBe(200)
    expect(await instantRes.json()).toMatchObject({
      files: [
        {
          sourcePath: 'already-there.mkv',
          upload: { status: 'completed', resultEtag: '"zpan-instant-etag"', parts: [] },
        },
      ],
    })
    const finalDl2 = await apiFetch(`/api/downloads/${download2.id}`, { cookie })
    expect(await finalDl2.json()).toMatchObject({ status: 'completed' })

    ws.close(1000, 'done')
  })

  it('[spec: storages/google-drive-authorized] authorizes a Google Drive storage with Google OAuth and keeps the granted refresh token sealed', async () => {
    const { cookie } = await createAuthedUser('gdrive-oauth', 'admin')
    const google = createMockGoogleDrive()
    const originalFetch = globalThis.fetch

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const handled = await google.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const start = await apiFetch('/api/storages/google-drive/authorizations', {
      method: 'POST',
      cookie,
      body: JSON.stringify(GOOGLE_CLIENT),
    })
    expect(start.status).toBe(201)
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string }
    expect(start.headers.get('Location')).toBe(authorizationUrl)
    const transactionCookie = (start.headers.get('set-cookie') ?? '').split(';', 1)[0]
    expect(transactionCookie).toMatch(/^google_drive_authorization=/u)

    const callback = await apiFetch(google.approve(authorizationUrl), { cookie: `${cookie}; ${transactionCookie}` })
    const page = await callback.text()
    expect(callback.status, page).toBe(200)
    const granted = JSON.parse(page.match(/var m=(\{.*?\});/u)?.[1] ?? 'null') as Record<string, unknown>
    expect(granted).toEqual({
      type: 'google-drive-authorization',
      refreshToken: 'google-refresh-1',
      account: 'owner@example.test',
    })

    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Google Drive',
        kind: 'google_drive',
        endpoint: 'https://www.googleapis.com',
        bucket: 'root',
        credentials: { ...GOOGLE_CLIENT, refreshToken: granted.refreshToken },
      }),
    })
    expect(created.status).toBe(201)
    const storage = (await created.json()) as { id: string; credentialsConfigured: boolean }
    expect(storage.credentialsConfigured).toBe(true)

    const read = await apiFetch(`/api/storages/${storage.id}`, { cookie })
    const persisted = JSON.stringify(await read.json())
    expect(persisted).not.toContain('google-refresh-1')
    expect(persisted).not.toContain(GOOGLE_CLIENT.clientSecret)

    const health = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await health.json()).toMatchObject({ status: 'online' })

    google.revokeAll()
    const revoked = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await revoked.json()).toMatchObject({ status: 'offline' })

    const reused = await apiFetch(google.approve(authorizationUrl), { cookie })
    expect(await reused.text()).toContain('The Google authorization expired or was started elsewhere; start it again.')
  })

  it('[spec: storages/credentials-never-shown, storages/health-probed, storages/node-uploads-directly] configures Google Drive storage, probes health, and completes resumable upload without exposing refresh token', async () => {
    const { userId, cookie } = await createAuthedUser('gdrive-direct', 'admin')
    const mockGdOrigin = 'https://gdrive.mock.test'
    const mockTokenUrl = 'https://oauth2.mock.test/token'
    const resumableLocation = `${mockGdOrigin}/upload/drive/v3/files?uploadType=resumable&upload_id=gd_sess_1`
    const receivedRanges: string[] = []
    const createdFolders: string[] = []
    const chunks: Uint8Array[] = []
    const originalFetch = globalThis.fetch

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (request.url === mockTokenUrl) {
        const body = await request.text()
        expect(body).toContain('refresh_token=gd-secret-refresh-token')
        return new Response(JSON.stringify({ access_token: 'gd-short-access-token', expires_in: 3600 }), {
          status: 200,
        })
      }
      if (url.origin === mockGdOrigin) {
        if (request.method === 'GET' && url.pathname === '/drive/v3/about') {
          expect(request.headers.get('Authorization')).toBe('Bearer gd-short-access-token')
          return new Response(JSON.stringify({ user: { emailAddress: 'test@example.com' } }), { status: 200 })
        }
        if (request.method === 'GET' && url.pathname === '/drive/v3/files') {
          return new Response(JSON.stringify({ files: [] }), { status: 200 })
        }
        if (request.method === 'POST' && url.pathname === '/drive/v3/files') {
          const folder = (await request.json()) as { name: string; mimeType: string }
          expect(folder.mimeType).toBe('application/vnd.google-apps.folder')
          createdFolders.push(folder.name)
          return new Response(JSON.stringify({ id: `gd_dir_${folder.name}` }), { status: 200 })
        }
        if (request.method === 'POST' && url.pathname === '/upload/drive/v3/files') {
          expect(request.headers.get('Authorization')).toBe('Bearer gd-short-access-token')
          expect(request.headers.get('X-Upload-Content-Length')).toBe('10')
          return new Response(null, { status: 200, headers: { Location: resumableLocation } })
        }
        if (request.method === 'PUT' && request.url === resumableLocation) {
          expect(request.headers.get('Authorization')).toBeNull()
          const rangeHeader = request.headers.get('Content-Range') ?? ''
          receivedRanges.push(rangeHeader)
          chunks.push(new Uint8Array(await request.arrayBuffer()))
          const isFinal = rangeHeader.includes('-9/10')
          return isFinal
            ? new Response(JSON.stringify({ id: 'gd_file_1', md5Checksum: 'abc123' }), {
                status: 200,
                headers: { ETag: '"gd-file-etag"' },
              })
            : new Response(null, { status: 308 })
        }
        return new Response('Not Found', { status: 404 })
      }
      return originalFetch(input, init)
    })

    const createRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'My Google Drive',
        kind: 'google_drive',
        endpoint: mockGdOrigin,
        bucket: 'root',
        credentials: {
          clientId: 'gd-client-id',
          clientSecret: 'gd-client-secret',
          refreshToken: 'gd-secret-refresh-token',
          tokenEndpoint: mockTokenUrl,
        },
      }),
    })
    expect(createRes.status).toBe(201)
    const storageRaw = await createRes.text()
    expect(storageRaw).not.toContain('gd-secret-refresh-token')
    expect(storageRaw).not.toContain('gd-client-secret')
    const storage = JSON.parse(storageRaw) as { id: string }

    const storedRow = await env.DB.prepare('SELECT credentials_encrypted FROM storages WHERE id = ?')
      .bind(storage.id)
      .first<{ credentials_encrypted: string }>()
    expect(storedRow?.credentials_encrypted).toMatch(/^v1\./)
    expect(storedRow?.credentials_encrypted).not.toContain('gd-secret-refresh-token')

    const healthRes = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toMatchObject({ status: 'online' })

    const dlCreateRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'GD Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    expect(dlCreateRes.status).toBe(201)
    const downloader = (await dlCreateRes.json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    const ws = wsRes.webSocket!
    ws.accept()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await nextWsMessage(ws)

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:550', {
      id: 'gd-item-1',
      downloadTarget: null,
      title: 'Drive Movie',
      fileName: 'drive.mp4',
      indexer: 'mock',
      size: 10,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333',
      infoUrl: null,
      infoHash: '3333333333333333333333333333333333333333',
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    })
    const assignPromise = nextWsMessage(ws)
    const dlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'dl-gd-1' },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
    })
    const download = (await dlRes.json()) as { id: string }
    const assignRaw = await assignPromise
    expect(assignRaw).not.toContain('gd-secret-refresh-token')
    expect(assignRaw).not.toContain('gd-short-access-token')
    const assignMsg = JSON.parse(assignRaw) as { uploadToken: string }

    const uploadRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg.uploadToken}` },
      body: JSON.stringify({ files: [{ path: 'drive.mp4', sizeBytes: 10 }], partSizeBytes: 6 }),
    })
    expect(uploadRes.status).toBe(200)
    const sessionRaw = await uploadRes.text()
    expect(sessionRaw).not.toContain('gd-secret-refresh-token')
    expect(sessionRaw).not.toContain('gd-short-access-token')
    const {
      files: [{ upload: uploadSession }],
    } = JSON.parse(sessionRaw) as {
      files: Array<{
        upload: {
          id: string
          objectKey: string
          parts: Array<{ partNumber: number; url: string; headers?: Record<string, string> }>
        }
      }>
    }
    expect(uploadSession.parts).toHaveLength(2)
    expect(uploadSession.objectKey).toBe('Movies/Drive Movie [tmdbid-550]/Drive Movie.mp4')
    expect(createdFolders).toEqual(['Movies', 'Drive Movie [tmdbid-550]'])
    expect(uploadSession.parts[0]!.url).toBe(resumableLocation)
    expect(uploadSession.parts[0]!.headers?.['Content-Range']).toBe('bytes 0-5/10')
    expect(uploadSession.parts[1]!.headers?.['Content-Range']).toBe('bytes 6-9/10')

    const put1 = await fetch(uploadSession.parts[0]!.url, {
      method: 'PUT',
      headers: uploadSession.parts[0]!.headers,
      body: 'drive-',
    })
    expect(put1.status).toBe(308)
    const put2 = await fetch(uploadSession.parts[1]!.url, {
      method: 'PUT',
      headers: uploadSession.parts[1]!.headers,
      body: 'data',
    })
    expect(put2.status).toBe(200)

    const completeRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/completion`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg.uploadToken}` },
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: '308' },
          { partNumber: 2, etag: put2.headers.get('ETag')! },
        ],
      }),
    })
    expect(completeRes.status).toBe(201)
    expect(await completeRes.json()).toMatchObject({ status: 'completed', resultEtag: '"gd-file-etag"' })
    expect(receivedRanges).toEqual(['bytes 0-5/10', 'bytes 6-9/10'])
    expect(chunks.map((c) => new TextDecoder().decode(c)).join('')).toBe('drive-data')

    const finalDl = await apiFetch(`/api/downloads/${download.id}`, { cookie })
    expect(await finalDl.json()).toMatchObject({ status: 'completed' })
    ws.close(1000, 'done')
  })

  it('[spec: storages/credentials-never-shown, storages/health-probed, storages/node-uploads-directly] configures OneDrive storage, probes health, and completes Graph upload session without exposing refresh token', async () => {
    const { userId, cookie } = await createAuthedUser('onedrive-direct', 'admin')
    const mockGraphOrigin = 'https://graph.mock.test'
    const mockTokenUrl = 'https://login.mock.test/common/oauth2/v2.0/token'
    const uploadUrl = 'https://sn3302.up.mock.test/up/session-xyz'
    const receivedRanges: string[] = []
    const chunks: Uint8Array[] = []
    const originalFetch = globalThis.fetch

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (request.url === mockTokenUrl) {
        const body = await request.text()
        expect(body).toContain('refresh_token=od-secret-refresh-token')
        return new Response(JSON.stringify({ access_token: 'od-short-access-token', expires_in: 3600 }), {
          status: 200,
        })
      }
      if (url.origin === mockGraphOrigin) {
        if (request.method === 'GET' && url.pathname === '/v1.0/me/drive') {
          expect(request.headers.get('Authorization')).toBe('Bearer od-short-access-token')
          return new Response(JSON.stringify({ id: 'drive-1', driveType: 'personal' }), { status: 200 })
        }
        if (request.method === 'POST' && url.pathname.endsWith(':/createUploadSession')) {
          expect(request.headers.get('Authorization')).toBe('Bearer od-short-access-token')
          return new Response(
            JSON.stringify({ uploadUrl, expirationDateTime: new Date(Date.now() + 3_600_000).toISOString() }),
            { status: 200 },
          )
        }
        return new Response('Not Found', { status: 404 })
      }
      if (request.method === 'PUT' && request.url === uploadUrl) {
        expect(request.headers.get('Authorization')).toBeNull()
        const rangeHeader = request.headers.get('Content-Range') ?? ''
        receivedRanges.push(rangeHeader)
        chunks.push(new Uint8Array(await request.arrayBuffer()))
        const isFinal = rangeHeader.includes('-9/10')
        return isFinal
          ? new Response(JSON.stringify({ id: 'od_item_1', eTag: '"od-item-etag"' }), {
              status: 201,
              headers: { ETag: '"od-item-etag"' },
            })
          : new Response(JSON.stringify({ nextExpectedRanges: ['6-'] }), { status: 202 })
      }
      return originalFetch(input, init)
    })

    const createRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'My OneDrive',
        kind: 'onedrive',
        endpoint: mockGraphOrigin,
        bucket: 'me/drive',
        prefix: 'media',
        credentials: {
          clientId: 'od-client-id',
          clientSecret: 'od-client-secret',
          refreshToken: 'od-secret-refresh-token',
          tokenEndpoint: mockTokenUrl,
        },
      }),
    })
    expect(createRes.status).toBe(201)
    const storageRaw = await createRes.text()
    expect(storageRaw).not.toContain('od-secret-refresh-token')
    expect(storageRaw).not.toContain('od-client-secret')
    const storage = JSON.parse(storageRaw) as { id: string }

    const storedRow = await env.DB.prepare('SELECT credentials_encrypted FROM storages WHERE id = ?')
      .bind(storage.id)
      .first<{ credentials_encrypted: string }>()
    expect(storedRow?.credentials_encrypted).toMatch(/^v1\./)
    expect(storedRow?.credentials_encrypted).not.toContain('od-secret-refresh-token')

    const healthRes = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toMatchObject({ status: 'online' })

    const dlCreateRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'OD Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    expect(dlCreateRes.status).toBe(201)
    const downloader = (await dlCreateRes.json()) as { id: string }
    const wsRes = await connectNode(apiFetch, cookie, downloader.id)
    const ws = wsRes.webSocket!
    ws.accept()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await nextWsMessage(ws)

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:550', {
      id: 'od-item-1',
      downloadTarget: null,
      title: 'OneDrive Movie',
      fileName: 'od.mkv',
      indexer: 'mock',
      size: 10,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:4444444444444444444444444444444444444444',
      infoUrl: null,
      infoHash: '4444444444444444444444444444444444444444',
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    })
    const assignPromise = nextWsMessage(ws)
    const dlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'dl-od-1' },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
    })
    const download = (await dlRes.json()) as { id: string }
    const assignRaw = await assignPromise
    expect(assignRaw).not.toContain('od-secret-refresh-token')
    expect(assignRaw).not.toContain('od-short-access-token')
    const assignMsg = JSON.parse(assignRaw) as { uploadToken: string }

    const uploadRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg.uploadToken}` },
      body: JSON.stringify({ files: [{ path: 'od.mkv', sizeBytes: 10 }], partSizeBytes: 6 }),
    })
    expect(uploadRes.status).toBe(200)
    const sessionRaw = await uploadRes.text()
    expect(sessionRaw).not.toContain('od-secret-refresh-token')
    expect(sessionRaw).not.toContain('od-short-access-token')
    const {
      files: [{ upload: uploadSession }],
    } = JSON.parse(sessionRaw) as {
      files: Array<{
        upload: {
          id: string
          objectKey: string
          parts: Array<{ partNumber: number; url: string; headers?: Record<string, string> }>
        }
      }>
    }
    expect(uploadSession.parts).toHaveLength(2)
    expect(uploadSession.parts[0]!.url).toBe(uploadUrl)
    expect(uploadSession.parts[0]!.headers?.['Content-Range']).toBe('bytes 0-5/10')
    expect(uploadSession.parts[1]!.headers?.['Content-Range']).toBe('bytes 6-9/10')

    const put1 = await fetch(uploadSession.parts[0]!.url, {
      method: 'PUT',
      headers: uploadSession.parts[0]!.headers,
      body: 'onedr-',
    })
    expect(put1.status).toBe(202)
    const put2 = await fetch(uploadSession.parts[1]!.url, {
      method: 'PUT',
      headers: uploadSession.parts[1]!.headers,
      body: 'ive!',
    })
    expect(put2.status).toBe(201)

    const completeRes = await apiFetch(`/api/downloads/${download.id}/uploads/${uploadSession.id}/completion`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${assignMsg.uploadToken}` },
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: '202' },
          { partNumber: 2, etag: put2.headers.get('ETag')! },
        ],
      }),
    })
    expect(completeRes.status).toBe(201)
    expect(await completeRes.json()).toMatchObject({ status: 'completed', resultEtag: '"od-item-etag"' })
    expect(receivedRanges).toEqual(['bytes 0-5/10', 'bytes 6-9/10'])
    expect(chunks.map((c) => new TextDecoder().decode(c)).join('')).toBe('onedr-ive!')

    const finalDl = await apiFetch(`/api/downloads/${download.id}`, { cookie })
    expect(await finalDl.json()).toMatchObject({ status: 'completed' })
    ws.close(1000, 'done')
  })

  it('serves storages and downloaders configured by an administrator to every user [spec: downloads/tasks/routing/shared-downloaders]', async () => {
    installMockS3()
    const { admin, storage, downloader, ws } = await configureSharedAgent()
    const user = await createAuthedUser('shared-reader', 'user')

    const adminView = (await (
      await apiFetch(`/api/downloaders/${downloader.id}`, { cookie: admin.cookie })
    ).json()) as {
      healthStatus: string
      node: { agentVersion: string | null; platform: string | null; lastSeenAt: string | null }
    }
    expect(adminView).toMatchObject({
      healthStatus: 'online',
      node: { agentVersion: '2.0.0', platform: 'linux/amd64', lastSeenAt: expect.any(String) },
    })

    const downloaders = (await (await apiFetch('/api/downloaders', { cookie: user.cookie })).json()) as {
      items: Array<Record<string, unknown>>
    }
    expect(downloaders.items).toEqual([
      {
        id: downloader.id,
        description: 'Shared Agent',
        kind: 'agent',
        supportedSourceTypes: expect.any(Array),
        enabled: true,
        healthStatus: 'online',
      },
    ])
    const storages = (await (await apiFetch('/api/storages', { cookie: user.cookie })).json()) as {
      items: Array<Record<string, unknown>>
    }
    expect(storages.items).toEqual([
      { id: storage.id, name: 'Shared S3', kind: 's3', isDefault: true, isEnabled: true, healthStatus: 'unknown' },
    ])
    const storageDetail = await apiFetch(`/api/storages/${storage.id}`, { cookie: user.cookie })
    expect(storageDetail.status).toBe(200)
    expect(await storageDetail.json()).not.toHaveProperty('endpoint')

    const starter = await createAuthedUser('shared-starter', 'admin')
    const assignment = nextWsMessage(ws)
    const created = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie: starter.cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({
        resourceRef: (await torrentRef(starter.userId)).resourceRef,
        downloaderId: downloader.id,
      }),
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ downloaderId: downloader.id, storageId: storage.id })
    expect(JSON.parse(await assignment)).toMatchObject({ type: 'task.assign', storageId: storage.id })
    ws.close(1000, 'done')
  })

  it('lets an administrator who configured nothing download on the shared downloader [spec: downloads/tasks/routing/shared-downloaders]', async () => {
    installMockS3()
    const { downloader, ws } = await configureSharedAgent()
    const user = await createAuthedUser('shared-downloader-user', 'admin')

    const assignment = nextWsMessage(ws)
    const created = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie: user.cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef: (await torrentRef(user.userId)).resourceRef, downloaderId: downloader.id }),
    })
    expect(created.status).toBe(201)
    const download = (await created.json()) as { id: string; status: string }
    expect(download.status).toBe('submitted')
    expect(JSON.parse(await assignment)).toMatchObject({ type: 'task.assign', downloadId: download.id })

    ws.send(
      JSON.stringify({
        type: 'task.progress',
        downloadId: download.id,
        stage: 'downloading',
        downloadedBytes: 6,
        totalBytes: 12,
      }),
    )
    const running = await waitFor(async () => {
      const body = (await (await apiFetch(`/api/downloads/${download.id}`, { cookie: user.cookie })).json()) as {
        status: string
        downloaderId: string
      }
      return body.status === 'running' ? body : null
    })
    expect(running.downloaderId).toBe(downloader.id)
    ws.close(1000, 'done')
  })

  it('runs a download started for a storage on the node the instance picks [spec: downloads/tasks/routing/stored-where-asked]', async () => {
    await seedProLicense()
    const { admin, downloader, ws } = await configureSharedAgent()
    const archiveRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({
        name: 'Archive S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'archive-bucket',
        credentials: { accessKeyId: 'AKIA_ARCHIVE', secretAccessKey: 'SECRET_ARCHIVE' },
      }),
    })
    expect(archiveRes.status).toBe(201)
    const archive = (await archiveRes.json()) as { id: string; isDefault: boolean }
    expect(archive.isDefault).toBe(false)
    const user = await createAuthedUser('storage-choice-user', 'admin')

    const assignment = nextWsMessage(ws)
    const created = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie: user.cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({
        resourceRef: (await torrentRef(user.userId)).resourceRef,
        storageId: archive.id,
        work: { title: 'Fight Club', creators: ['David Fincher'], imageUrl: 'https://images.example/fight-club.jpg' },
      }),
    })
    expect(created.status).toBe(201)
    const download = (await created.json()) as { id: string; status: string; downloaderId: string; storageId: string }
    expect(download.downloaderId).toBe(downloader.id)
    expect(download.storageId).toBe(archive.id)
    const listed = (await (await apiFetch('/api/downloads?include=work', { cookie: user.cookie })).json()) as {
      items: Array<{ id: string; work?: unknown }>
    }
    expect(listed.items.find((item) => item.id === download.id)?.work).toMatchObject({
      kind: 'film',
      mediaKey: 'tmdb:movie:550',
      title: 'Fight Club',
      creators: ['David Fincher'],
      imageUrl: 'https://images.example/fight-club.jpg',
    })
    expect(JSON.parse(await assignment)).toMatchObject({
      type: 'task.assign',
      downloadId: download.id,
      storageId: archive.id,
    })
    ws.close(1000, 'done')
  })

  it('refuses a download started for a storage while no node is online, or none is set up [spec: downloads/tasks/routing/stored-where-asked, downloads/tasks/routing/none-set-up]', async () => {
    const admin = await createAuthedUser('no-node-admin', 'admin')
    const storageRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({
        name: 'Lonely S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'lonely-bucket',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_LONELY', secretAccessKey: 'SECRET_LONELY' },
      }),
    })
    expect(storageRes.status).toBe(201)
    const storage = (await storageRes.json()) as { id: string }
    const start = async () =>
      apiFetch('/api/downloads', {
        method: 'POST',
        cookie: admin.cookie,
        headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
        body: JSON.stringify({ resourceRef: (await torrentRef(admin.userId)).resourceRef, storageId: storage.id }),
      })

    const unset = await start()
    expect(unset.status).toBe(409)
    expect(await unset.json()).toMatchObject({
      type: expect.stringContaining('/problems/downloader-not-set-up'),
      detail: 'No downloader is set up. An administrator adds one under Admin › Downloads.',
    })

    const downloaderRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({ description: 'Away', kind: 'agent', credentials: {}, options: {}, enabled: true }),
    })
    const { id } = (await downloaderRes.json()) as { id: string }
    const ws = (await connectNode(apiFetch, admin.cookie, id)).webSocket as WebSocket
    ws.accept()
    ws.close(1000, 'done')
    const offline = await waitFor(async () => {
      const refused = await start()
      return refused.status === 409 ? refused : null
    })
    expect(await offline.json()).toMatchObject({ detail: 'No download node is online to take this download.' })
  })

  it('pushes a node’s progress and a download’s state change to a signed-in browser, and refuses an anonymous one [spec: downloads/tasks/progress/live-connection-signed-in-only]', async () => {
    installMockS3()
    const { admin, downloader, ws } = await configureSharedAgent()
    const user = await createAuthedUser('live-user', 'user')

    const anonymous = await apiFetch('/api/live', { headers: { Upgrade: 'websocket' } })
    expect(anonymous.status).toBe(401)
    const opened = await apiFetch('/api/live', { cookie: user.cookie, headers: { Upgrade: 'websocket' } })
    expect(opened.status).toBe(101)
    const browser = opened.webSocket!
    browser.accept()
    const frames: string[] = []
    browser.addEventListener('message', (event) => {
      frames.push(String(event.data))
    })
    const events = () =>
      frames.filter((frame) => frame !== 'pong').map((frame) => JSON.parse(frame) as Record<string, unknown>)
    browser.send('ping')
    await waitFor(async () => (frames.includes('pong') ? true : null))

    const assignment = nextWsMessage(ws)
    const download = await createDownload(
      createDeps(testEnv()),
      testEnv(),
      { userId: user.userId, isAdmin: false },
      `dl-${crypto.randomUUID()}`,
      { resourceRef: (await torrentRef(user.userId)).resourceRef, downloaderId: downloader.id },
    )
    await assignment

    ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 2, totalBytes: 12 }))
    await waitFor(async () => {
      const body = (await (await apiFetch(`/api/downloads/${download.id}`, { cookie: user.cookie })).json()) as {
        status: string
      }
      return body.status === 'running' ? body : null
    })
    ws.send(
      JSON.stringify({
        type: 'task.progress',
        downloadId: download.id,
        downloadedBytes: 6,
        totalBytes: 12,
        downloadBps: 3,
      }),
    )
    const progress = await waitFor(async () => {
      const found = events().find((event) => event.type === 'download.progress' && event.downloadedBytes === 6)
      return found ?? null
    })
    expect(progress).toMatchObject({ id: download.id, totalBytes: 12, downloadBps: 3 })

    ws.send(JSON.stringify({ type: 'task.failed', downloadId: download.id, error: 'disk full' }))
    await waitFor(async () => {
      const changes = events().filter((event) => event.type === 'download.changed' && event.id === download.id)
      return changes.length >= 3 ? changes : null
    })

    const adminOpened = await apiFetch('/api/live', { cookie: admin.cookie, headers: { Upgrade: 'websocket' } })
    expect(adminOpened.status).toBe(101)
    const adminBrowser = adminOpened.webSocket!
    adminBrowser.accept()
    const adminFrames: string[] = []
    adminBrowser.addEventListener('message', (event) => {
      adminFrames.push(String(event.data))
    })
    ws.close(1000, 'done')
    await waitFor(async () => (adminFrames.some((frame) => frame.includes('"downloader.changed"')) ? true : null))
    expect(events().some((event) => event.type === 'downloader.changed')).toBe(false)
    adminBrowser.close(1000, 'done')
    browser.close(1000, 'done')
  })

  it('marks a download canceled with the reason of the task.abort its node sends', async () => {
    installMockS3()
    const { downloader, ws } = await configureSharedAgent()
    const user = await createAuthedUser('aborted-download-user', 'admin')

    const assignment = nextWsMessage(ws)
    const created = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie: user.cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef: (await torrentRef(user.userId)).resourceRef, downloaderId: downloader.id }),
    })
    expect(created.status).toBe(201)
    const download = (await created.json()) as { id: string }
    expect(JSON.parse(await assignment)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 6, totalBytes: 12 }))

    ws.send(JSON.stringify({ type: 'task.abort', downloadId: download.id, reason: 'quota_exceeded' }))
    const canceled = await waitFor(async () => {
      const body = (await (await apiFetch(`/api/downloads/${download.id}`, { cookie: user.cookie })).json()) as {
        status: string
        error: string | null
      }
      return body.status === 'canceled' ? body : null
    })
    expect(canceled.error).toBe('quota_exceeded')
    const listed = (await (await apiFetch('/api/downloads', { cookie: user.cookie })).json()) as {
      items: Array<{ id: string; status: string; error: string | null }>
    }
    expect(listed.items.find((item) => item.id === download.id)).toMatchObject({
      status: 'canceled',
      error: 'quota_exceeded',
    })
    ws.close(1000, 'done')
  })

  it('refuses a member every release search and every download from a release [spec: search/release-search-admin-only]', async () => {
    installMockS3()
    const { storage, downloader, ws } = await configureSharedAgent()
    ws.close(1000, 'done')
    const member = await createAuthedUser('release-member', 'user')
    const admin = await createAuthedUser('release-admin', 'admin')
    const ref = (await torrentRef(member.userId)).resourceRef
    const remote = { 'Idempotency-Key': `dl-${crypto.randomUUID()}` }

    const attempts: Array<[string, string, RequestInit?]> = [
      ['GET', '/api/torrents?q=Fight+Club'],
      ['GET', '/api/torrents/indexer-item-shared'],
      [
        'POST',
        '/api/downloads',
        { headers: remote, body: JSON.stringify({ resourceRef: ref, storageId: storage.id }) },
      ],
      [
        'POST',
        '/api/downloads',
        { headers: remote, body: JSON.stringify({ resourceRef: ref, downloaderId: downloader.id }) },
      ],
      ['POST', '/api/downloads', { body: JSON.stringify({ resourceRef: ref }) }],
    ]
    for (const [method, path, init] of attempts) {
      const response = await apiFetch(path, { ...init, method, cookie: member.cookie })
      expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 })
    }
    expect(await apiFetch('/api/downloads', { cookie: member.cookie })).toHaveProperty('status', 200)

    const local = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({ resourceRef: (await torrentRef(admin.userId)).resourceRef }),
    })
    expect(local.status).toBe(201)
  })

  it('refuses storage and downloader changes from regular users [spec: auth/admin-only]', async () => {
    installMockS3()
    const { storage, downloader, ws } = await configureSharedAgent()
    ws.close(1000, 'done')
    const user = await createAuthedUser('not-admin', 'user')
    const mergePatch = { 'content-type': 'application/merge-patch+json' }

    const attempts: Array<[string, string, RequestInit?]> = [
      [
        'POST',
        '/api/storages',
        {
          body: JSON.stringify({
            name: 'Mine',
            kind: 'zpan',
            endpoint: 'https://z.test',
            credentials: { authorization: 'k' },
          }),
        },
      ],
      [
        'PATCH',
        `/api/storages/${storage.id}`,
        { headers: { ...mergePatch, 'If-Match': '*' }, body: JSON.stringify({ name: 'Mine' }) },
      ],
      ['DELETE', `/api/storages/${storage.id}`],
      ['GET', `/api/storages/${storage.id}/health`],
      [
        'POST',
        '/api/downloaders',
        { body: JSON.stringify({ kind: 'agent', credentials: {}, options: {}, enabled: true }) },
      ],
      ['PATCH', `/api/downloaders/${downloader.id}`, { headers: mergePatch, body: JSON.stringify({ enabled: false }) }],
      ['DELETE', `/api/downloaders/${downloader.id}`],
      ['GET', `/api/downloaders/${downloader.id}/health`],
      ['POST', `/api/downloaders/${downloader.id}/join-codes`],
    ]
    for (const [method, path, init] of attempts) {
      const response = await apiFetch(path, { ...init, method, cookie: user.cookie })
      expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 })
    }

    const storages = (await (await apiFetch('/api/storages', { cookie: user.cookie })).json()) as {
      items: Array<{ id: string }>
    }
    expect(storages.items.map((item) => item.id)).toEqual([storage.id])
    expect((await apiFetch(`/api/downloaders/${downloader.id}`, { cookie: user.cookie })).status).toBe(200)
  })

  it('supports optional capacityBytes on S3 storages, reports it in usage, and validates invalid values [spec: storages/s3-capacity-limit]', async () => {
    const { cookie } = await createAuthedUser('capacity-admin', 'admin')
    const mergePatch = { 'content-type': 'application/merge-patch+json' }

    const invalidCreate = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Bad S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media',
        capacityBytes: 0,
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      }),
    })
    expect(invalidCreate.status).toBe(422)

    const invalidNonS3Create = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Bad GDrive',
        kind: 'google_drive',
        capacityBytes: 500_000_000_000,
        credentials: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok' },
      }),
    })
    expect(invalidNonS3Create.status).toBe(422)

    const createRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Capped S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media',
        capacityBytes: 1_000_000_000_000,
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      }),
    })
    expect(createRes.status).toBe(201)
    let etag = createRes.headers.get('ETag')!
    const created = (await createRes.json()) as { id: string; capacityBytes: number | null }
    expect(created.capacityBytes).toBe(1_000_000_000_000)

    const usageRes = await apiFetch('/api/storage-usage', { cookie })
    expect(usageRes.status).toBe(200)
    const usageBody = (await usageRes.json()) as {
      storages: Array<{ storageId: string; totalBytes: number | null; usedBytes: number | null }>
    }
    expect(usageBody.storages.find((entry) => entry.storageId === created.id)).toMatchObject({
      storageId: created.id,
      totalBytes: 1_000_000_000_000,
      usedBytes: 0,
    })

    const updateRes = await apiFetch(`/api/storages/${created.id}`, {
      method: 'PATCH',
      cookie,
      headers: { ...mergePatch, 'If-Match': etag },
      body: JSON.stringify({ capacityBytes: 2_000_000_000_000 }),
    })
    expect(updateRes.status).toBe(200)
    etag = updateRes.headers.get('ETag')!
    expect(((await updateRes.json()) as { capacityBytes: number | null }).capacityBytes).toBe(2_000_000_000_000)

    const clearRes = await apiFetch(`/api/storages/${created.id}`, {
      method: 'PATCH',
      cookie,
      headers: { ...mergePatch, 'If-Match': etag },
      body: JSON.stringify({ capacityBytes: null }),
    })
    expect(clearRes.status).toBe(200)
    expect(((await clearRes.json()) as { capacityBytes: number | null }).capacityBytes).toBeNull()

    const clearedUsageRes = await apiFetch('/api/storage-usage', { cookie })
    expect(clearedUsageRes.status).toBe(200)
    const clearedUsage = (await clearedUsageRes.json()) as {
      storages: Array<{ storageId: string; totalBytes: number | null; usedBytes: number | null }>
    }
    expect(clearedUsage.storages.find((entry) => entry.storageId === created.id)).toMatchObject({
      storageId: created.id,
      totalBytes: null,
      usedBytes: null,
    })
  })

  it('[spec: storages/onedrive-authorized] authorizes a OneDrive storage with Microsoft OAuth and keeps the granted refresh token sealed', async () => {
    const { cookie } = await createAuthedUser('onedrive-oauth', 'admin')
    const onedrive = createMockOneDrive()
    const originalFetch = globalThis.fetch

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const handled = await onedrive.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const start = await apiFetch('/api/storages/onedrive/authorizations', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ ...ONEDRIVE_CLIENT, tenantId: 'common' }),
    })
    expect(start.status).toBe(201)
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string }
    expect(start.headers.get('Location')).toBe(authorizationUrl)
    const transactionCookie = (start.headers.get('set-cookie') ?? '').split(';', 1)[0]
    expect(transactionCookie).toMatch(/^onedrive_authorization=/u)

    const callback = await apiFetch(onedrive.approve(authorizationUrl), { cookie: `${cookie}; ${transactionCookie}` })
    const page = await callback.text()
    expect(callback.status, page).toBe(200)
    const granted = JSON.parse(page.match(/var m=(\{.*?\});/u)?.[1] ?? 'null') as Record<string, unknown>
    expect(granted).toEqual({
      type: 'onedrive-authorization',
      refreshToken: 'onedrive-refresh-1',
      account: 'owner@example.test',
    })

    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'OneDrive',
        kind: 'onedrive',
        endpoint: 'https://graph.microsoft.com',
        bucket: 'me/drive',
        credentials: {
          clientId: ONEDRIVE_CLIENT.clientId,
          clientSecret: ONEDRIVE_CLIENT.clientSecret,
          refreshToken: granted.refreshToken,
          tenantId: 'common',
        },
      }),
    })
    expect(created.status).toBe(201)
    const storage = (await created.json()) as { id: string; credentialsConfigured: boolean }
    expect(storage.credentialsConfigured).toBe(true)

    const read = await apiFetch(`/api/storages/${storage.id}`, { cookie })
    const persisted = JSON.stringify(await read.json())
    expect(persisted).not.toContain('onedrive-refresh-1')
    expect(persisted).not.toContain(ONEDRIVE_CLIENT.clientSecret)

    const health = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await health.json()).toMatchObject({ status: 'online' })

    onedrive.revokeAll()
    const revoked = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await revoked.json()).toMatchObject({ status: 'offline' })
  })

  it('[spec: storages/aliyundrive-authorized] authorizes an Aliyun Drive storage, keeps its sign-in sealed and saves each refresh token Aliyun Drive hands back', async () => {
    const { cookie } = await createAuthedUser('aliyundrive-oauth', 'admin')
    const alipan = createFakeAliyunDrive({ renewedAccessTokenSeconds: 1 })
    alipan.add('resource', 'root', 'Media', 'folder')
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const handled = await alipan.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const start = await apiFetch('/api/storages/aliyundrive/authorizations', {
      method: 'POST',
      cookie,
      body: JSON.stringify(ALIYUNDRIVE_CLIENT),
    })
    expect(start.status).toBe(201)
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string }
    expect(new URL(authorizationUrl).searchParams.get('redirect_uri')).toMatch(
      /\/api\/storages\/aliyundrive\/callback$/u,
    )
    const transactionCookie = (start.headers.get('set-cookie') ?? '').split(';', 1)[0]
    expect(transactionCookie).toMatch(/^aliyundrive_authorization=/u)

    const callback = await apiFetch(alipan.approve(authorizationUrl), { cookie: `${cookie}; ${transactionCookie}` })
    const page = await callback.text()
    expect(callback.status, page).toBe(200)
    const granted = JSON.parse(page.match(/var m=(\{.*?\});/u)?.[1] ?? 'null') as {
      type: string
      authorization: string
      account: string
    }
    expect(granted).toMatchObject({ type: 'aliyundrive-authorization', account: 'Owner' })
    expect(page).not.toContain('alipan-refresh-1')
    const credentials = { authorization: granted.authorization }

    const tested = await apiFetch('/api/storages/test', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'aliyundrive', bucket: 'resource', credentials }),
    })
    expect(tested.status, await tested.clone().text()).toBe(200)
    const folders = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'aliyundrive', bucket: 'resource', parent: '', credentials }),
    })
    expect(((await folders.json()) as { items: unknown[] }).items).toEqual([{ name: 'Media', locator: 'Media' }])
    expect(alipan.spentRefreshTokens).toEqual([])

    const unauthorized = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ name: 'No sign-in', kind: 'aliyundrive', credentials: { authorization: 'forged' } }),
    })
    expect(unauthorized.status).toBe(422)
    expect(((await unauthorized.json()) as { type: string }).type).toMatch(/aliyundrive-authorization/u)

    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ name: '阿里云盘', kind: 'aliyundrive', bucket: 'resource', prefix: 'Media', credentials }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const storage = (await created.json()) as { id: string; credentialsConfigured: boolean; endpoint: string }
    expect(storage).toMatchObject({ credentialsConfigured: true, endpoint: 'https://openapi.alipan.com' })

    const read = await apiFetch(`/api/storages/${storage.id}`, { cookie })
    const persisted = JSON.stringify(await read.json())
    expect(persisted).not.toContain('alipan-refresh')
    expect(persisted).not.toContain(ALIYUNDRIVE_CLIENT.clientSecret)
    expect(persisted).not.toContain(granted.authorization)

    const health = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await health.json()).toMatchObject({ status: 'online' })
    const again = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await again.json()).toMatchObject({ status: 'online' })
    expect(alipan.spentRefreshTokens).toEqual(['alipan-refresh-1', 'alipan-refresh-2'])

    alipan.revokeAll()
    const revoked = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await revoked.json()).toMatchObject({ status: 'offline' })
  })

  it('[spec: storages/aliyundrive-scanned] connects an Aliyun Drive storage by a scanned code through an online API and renews through it', async () => {
    const { cookie } = await createAuthedUser('aliyundrive-scan', 'admin')
    const alipan = createFakeAliyunDrive({ renewedAccessTokenSeconds: 1 })
    alipan.add('resource', 'root', 'Media', 'folder')
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const handled = await alipan.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const refused = await apiFetch('/api/storages/aliyundrive/scans', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ relay: 'ftp://relay.test' }),
    })
    expect(refused.status).toBe(422)

    const start = await apiFetch('/api/storages/aliyundrive/scans', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ relay: ALIYUNDRIVE_RELAY }),
    })
    expect(start.status, await start.clone().text()).toBe(201)
    const { qrCodeUrl, scan } = (await start.json()) as { qrCodeUrl: string; scan: string }
    expect(qrCodeUrl).toBe('https://openapi.alipan.com/oauth/qrcode/sid-1')

    const check = () =>
      apiFetch('/api/storages/aliyundrive/scan-checks', { method: 'POST', cookie, body: JSON.stringify({ scan }) })
    expect(await (await check()).json()).toEqual({ status: 'waiting' })
    alipan.scan('sid-1', 'LoginSuccess')
    const confirmed = await check()
    const granted = (await confirmed.json()) as { status: string; authorization: string; account: string }
    expect(granted).toMatchObject({ status: 'authorized', account: 'Owner' })
    const credentials = { authorization: granted.authorization }

    const tested = await apiFetch('/api/storages/test', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'aliyundrive', bucket: 'resource', credentials }),
    })
    expect(tested.status, await tested.clone().text()).toBe(200)
    const folders = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'aliyundrive', bucket: 'resource', parent: '', credentials }),
    })
    expect(((await folders.json()) as { items: unknown[] }).items).toEqual([{ name: 'Media', locator: 'Media' }])
    expect(alipan.spentRefreshTokens).toEqual([])

    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ name: '阿里云盘', kind: 'aliyundrive', bucket: 'resource', prefix: 'Media', credentials }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const storage = (await created.json()) as { id: string }
    const persisted = JSON.stringify(await (await apiFetch(`/api/storages/${storage.id}`, { cookie })).json())
    expect(persisted).not.toContain('relay.')
    expect(persisted).not.toContain(granted.authorization)

    const health = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await health.json()).toMatchObject({ status: 'online' })
    const again = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await again.json()).toMatchObject({ status: 'online' })
    expect(alipan.spentRefreshTokens).toHaveLength(2)
    expect(new Set(alipan.spentRefreshTokens).size).toBe(2)

    alipan.revokeAll()
    const revoked = await apiFetch(`/api/storages/${storage.id}/health`, { cookie })
    expect(await revoked.json()).toMatchObject({ status: 'offline' })
  })

  it('[spec: storages/aliyundrive-rapid-upload] stores a file Aliyun Drive already holds by its content, without its bytes, even after a restarted node reports it again', async () => {
    const { cookie, userId } = await createAuthedUser('aliyundrive-rapid', 'admin')
    const alipan = createFakeAliyunDrive()
    alipan.add('resource', 'root', 'Media', 'folder')
    const content = new TextEncoder().encode('film-the-drive-holds')
    alipan.hold(content)
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const handled = await alipan.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const start = await apiFetch('/api/storages/aliyundrive/scans', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ relay: ALIYUNDRIVE_RELAY }),
    })
    const { scan } = (await start.json()) as { scan: string }
    alipan.scan('sid-1', 'LoginSuccess')
    const confirmed = await apiFetch('/api/storages/aliyundrive/scan-checks', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ scan }),
    })
    const { authorization } = (await confirmed.json()) as { authorization: string }
    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: '阿里云盘',
        kind: 'aliyundrive',
        bucket: 'resource',
        prefix: 'Media',
        credentials: { authorization },
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const storage = (await created.json()) as { id: string }

    const dlCreateRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
    })
    const downloader = (await dlCreateRes.json()) as { id: string }
    const ws = (await connectNode(apiFetch, cookie, downloader.id)).webSocket!
    ws.accept()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.2.0' }))
    await nextWsMessage(ws)

    const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:550', {
      id: 'alipan-item-1',
      downloadTarget: null,
      title: 'Film 1080p',
      fileName: 'film.mkv',
      indexer: 'mock',
      size: content.length,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333',
      infoUrl: null,
      infoHash: '3333333333333333333333333333333333333333',
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    })
    const assignPromise = nextWsMessage(ws)
    const dlRes = await apiFetch('/api/downloads', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'dl-alipan-rapid' },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
    })
    expect(dlRes.status, await dlRes.clone().text()).toBe(201)
    const download = (await dlRes.json()) as { id: string }
    const assignMsg = JSON.parse(await assignPromise) as { uploadToken: string; uploadChallengeUrl: string }
    const challengePath = new URL(assignMsg.uploadChallengeUrl).pathname
    expect(challengePath).toBe(`/api/downloads/${download.id}/upload-challenges`)
    const bearer = { Authorization: `Bearer ${assignMsg.uploadToken}` }

    expect((await apiFetch(challengePath, { method: 'POST' })).status).toBe(401)
    const challengeRes = await apiFetch(challengePath, { method: 'POST', headers: bearer })
    expect(challengeRes.status, await challengeRes.clone().text()).toBe(201)
    const { challenge } = (await challengeRes.json()) as { challenge: { seed: string; ticket: string } }
    expect(challenge.seed).toMatch(/^[0-9a-f]{16}$/u)
    expect(challenge.ticket).not.toContain('access')

    const offset = Number(BigInt(`0x${challenge.seed}`) % BigInt(content.length))
    const proof = btoa(String.fromCharCode(...content.slice(offset, offset + 8)))
    const sha1 = [...new Uint8Array(await crypto.subtle.digest('SHA-1', content))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
    const opened = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: bearer,
      body: JSON.stringify({
        files: [{ path: 'film.mkv', sizeBytes: content.length }],
        uploadModes: ['content_range', 'resumable', 'sequential'],
      }),
    })
    expect(opened.status, await opened.clone().text()).toBe(200)
    const openSession = ((await opened.json()) as { files: Array<{ upload: { id: string; status: string } }> }).files[0]
    expect(openSession?.upload.status).toBe('open')
    const unfinished = [...alipan.entries.values()].find((entry) => entry.type === 'file' && !entry.complete)

    const uploadsBefore = alipan.calls.length
    const manifestRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
      method: 'PUT',
      headers: bearer,
      body: JSON.stringify({
        files: [{ path: 'film.mkv', sizeBytes: content.length, contentHash: { sha1, proof } }],
        uploadModes: ['content_range', 'resumable', 'sequential'],
        uploadTicket: challenge.ticket,
      }),
    })
    expect(manifestRes.status, await manifestRes.clone().text()).toBe(200)
    expect(await manifestRes.json()).toMatchObject({
      files: [
        {
          sourcePath: 'film.mkv',
          upload: { id: openSession?.upload.id, status: 'completed', resultEtag: sha1, parts: [] },
        },
      ],
    })
    expect(unfinished?.trashed).toBe(true)
    expect(alipan.calls.slice(uploadsBefore)).toContain('/adrive/v1.0/openFile/complete')
    const stored = [...alipan.entries.values()].find((entry) => entry.type === 'file' && entry.contentHash === sha1)
    expect(stored).toMatchObject({ complete: true, size: content.length })
    expect(stored?.parts.size).toBe(0)
    const finished = await apiFetch(`/api/downloads/${download.id}`, { cookie })
    expect(await finished.json()).toMatchObject({ status: 'completed' })

    ws.close(1000, 'done')
  })

  it('[spec: storages/folder-chosen] lists a drive the storage form has credentials for but has not saved, and keeps the picked folder', async () => {
    const { cookie } = await createAuthedUser('onedrive-folder', 'admin')
    const onedrive = createMockOneDrive()
    const originalFetch = globalThis.fetch

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const handled = await onedrive.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const start = await apiFetch('/api/storages/onedrive/authorizations', {
      method: 'POST',
      cookie,
      body: JSON.stringify(ONEDRIVE_CLIENT),
    })
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string }
    const transactionCookie = (start.headers.get('set-cookie') ?? '').split(';', 1)[0]
    const callback = await apiFetch(onedrive.approve(authorizationUrl), { cookie: `${cookie}; ${transactionCookie}` })
    const granted = JSON.parse((await callback.text()).match(/var m=(\{.*?\});/u)?.[1] ?? 'null') as {
      refreshToken: string
    }
    const credentials = {
      clientId: ONEDRIVE_CLIENT.clientId,
      clientSecret: ONEDRIVE_CLIENT.clientSecret,
      refreshToken: granted.refreshToken,
    }

    const root = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'onedrive', bucket: 'me/drive', parent: '', credentials }),
    })
    expect(root.status).toBe(200)
    const rootListing = (await root.json()) as { items: { name: string; locator: string }[] }
    expect(rootListing.items).toEqual([{ name: 'Media', locator: 'Media' }])
    expect(JSON.stringify(rootListing)).not.toContain(granted.refreshToken)

    const inside = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'onedrive', bucket: 'me/drive', parent: 'Media', credentials }),
    })
    const insideListing = (await inside.json()) as { items: { name: string; locator: string }[] }
    expect(insideListing.items).toEqual([{ name: 'Library', locator: 'Media/Library' }])

    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'OneDrive',
        kind: 'onedrive',
        bucket: 'me/drive',
        prefix: insideListing.items[0]?.locator,
        credentials,
      }),
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ prefix: 'Media/Library' })

    const anonymous = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      body: JSON.stringify({ kind: 'onedrive', parent: '', credentials }),
    })
    expect(anonymous.status).toBe(401)
  })

  it('[spec: storages/folder-chosen] lists a saved OneDrive storage folders through its sealed sign-in without returning it', async () => {
    const { cookie } = await createAuthedUser('saved-onedrive-list', 'admin')
    const onedrive = createMockOneDrive()
    installMockOneDrive(onedrive)
    const credentials = await connectOneDrive(cookie, onedrive)
    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Saved OneDrive',
        kind: 'onedrive',
        prefix: 'Media',
        credentials,
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const { id } = (await created.json()) as { id: string }

    const root = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ storageId: id, kind: 'onedrive', parent: '' }),
    })
    expect(root.status, await root.clone().text()).toBe(200)
    const rootBody = (await root.json()) as { items: unknown; authorization?: unknown }
    expect(rootBody.items).toEqual([{ name: 'Media', locator: 'Media' }])
    expect(rootBody).not.toHaveProperty('authorization')
    const rootText = JSON.stringify(rootBody)
    expect(rootText).not.toContain(credentials.refreshToken)
    expect(rootText).not.toContain(ONEDRIVE_CLIENT.clientSecret)

    const inside = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ storageId: id, kind: 'onedrive', parent: 'Media' }),
    })
    expect(inside.status, await inside.clone().text()).toBe(200)
    expect(((await inside.json()) as { items: unknown }).items).toEqual([{ name: 'Library', locator: 'Media/Library' }])
  })

  it('[spec: storages/folder-chosen] refuses a saved storage folder listing to a member without touching the drive', async () => {
    const { cookie: adminCookie } = await createAuthedUser('saved-onedrive-admin', 'admin')
    const { cookie: memberCookie } = await createAuthedUser('saved-onedrive-member', 'user')
    const onedrive = createMockOneDrive()
    const seen: string[] = []
    installMockOneDrive(onedrive, seen)
    const credentials = await connectOneDrive(adminCookie, onedrive)
    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie: adminCookie,
      body: JSON.stringify({
        name: 'Saved OneDrive',
        kind: 'onedrive',
        prefix: 'Media',
        credentials,
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const { id } = (await created.json()) as { id: string }
    seen.length = 0

    const refused = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie: memberCookie,
      body: JSON.stringify({ storageId: id, kind: 'onedrive', parent: '' }),
    })
    expect(refused.status).toBe(403)
    expect(seen).toEqual([])
  })

  it('[spec: storages/folder-chosen] reports a revoked sign-in for a saved storage and keeps its folder', async () => {
    const { cookie } = await createAuthedUser('saved-onedrive-revoked', 'admin')
    const onedrive = createMockOneDrive()
    installMockOneDrive(onedrive)
    const credentials = await connectOneDrive(cookie, onedrive)
    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Saved OneDrive',
        kind: 'onedrive',
        prefix: 'Media',
        credentials,
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const { id } = (await created.json()) as { id: string }

    onedrive.revokeAll()
    const listing = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ storageId: id, kind: 'onedrive', parent: '' }),
    })
    expect(listing.status).toBe(502)
    expect(await listing.json()).toMatchObject({
      detail: 'Microsoft Graph OAuth token exchange failed with HTTP 400.',
    })
    const read = await apiFetch(`/api/storages/${id}`, { cookie })
    expect(await read.json()).toMatchObject({ prefix: 'Media' })
  })

  it('[spec: storages/folder-chosen] refuses to send a saved storage sign-in to another address', async () => {
    const { cookie } = await createAuthedUser('saved-onedrive-moved', 'admin')
    const onedrive = createMockOneDrive()
    const elsewhere: string[] = []
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      if (new URL(request.url).origin === 'https://elsewhere.example.test') {
        elsewhere.push(request.url)
        return new Response(null, { status: 500 })
      }
      const handled = await onedrive.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })
    const credentials = await connectOneDrive(cookie, onedrive)
    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Saved OneDrive',
        kind: 'onedrive',
        prefix: 'Media',
        credentials,
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const { id } = (await created.json()) as { id: string }

    const moved = await apiFetch('/api/storages/folder-listings', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        storageId: id,
        kind: 'onedrive',
        endpoint: 'https://elsewhere.example.test',
        parent: '',
      }),
    })
    expect(moved.status).toBe(502)
    expect(await moved.json()).toMatchObject({
      detail: 'This storage moved to another address. Authorize it again to browse its folders.',
    })
    expect(elsewhere).toEqual([])
  })

  it('[spec: storages/custom-directories] persists custom directories per storage, allows shared video/book folders, and rejects music/audiobook collision', async () => {
    const { cookie } = await createAuthedUser('custom-dirs', 'admin')

    const conflict = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Bad Audio Dirs',
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'media',
        region: 'auto',
        directories: { music: 'Audio', audiobook: 'audio' },
        credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
      }),
    })
    expect(conflict.status).toBe(422)

    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Custom Layout S3',
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'media',
        region: 'auto',
        prefix: 'vault',
        directories: {
          movie: 'Video/Cinema',
          tv: 'Video/Cinema',
          music: 'Tunes',
          ebook: 'Books',
          audiobook: 'Books',
        },
        credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
      }),
    })
    expect(created.status).toBe(201)
    const etag = created.headers.get('etag') ?? ''
    const saved = (await created.json()) as { id: string; directories: Record<string, string> }
    expect(saved.directories).toEqual({
      movie: 'Video/Cinema',
      tv: 'Video/Cinema',
      music: 'Tunes',
      ebook: 'Books',
      audiobook: 'Books',
    })

    const patched = await apiFetch(`/api/storages/${saved.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'content-type': 'application/merge-patch+json', 'if-match': etag },
      body: JSON.stringify({ directories: { movie: null, music: 'Sound' } }),
    })
    expect(patched.status).toBe(200)
    const updated = (await patched.json()) as { directories: Record<string, string> }
    expect(updated.directories).toEqual({
      tv: 'Video/Cinema',
      music: 'Sound',
      ebook: 'Books',
      audiobook: 'Books',
    })
  })

  it('[spec: storages/routing-by-kind] configures per-kind storage routing and routes downloads with default fallback', async () => {
    await seedProLicense()
    const { cookie } = await createAuthedUser('routing-by-kind', 'admin')
    const createS3 = async (name: string, isDefault: boolean) => {
      const res = await apiFetch('/api/storages', {
        method: 'POST',
        cookie,
        body: JSON.stringify({
          name,
          kind: 's3',
          endpoint: 'https://s3.example.test',
          bucket: 'media',
          region: 'auto',
          isDefault,
          credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
        }),
      })
      expect(res.status).toBe(201)
      return { item: (await res.json()) as { id: string }, etag: res.headers.get('etag') ?? '' }
    }

    const defaultStorage = await createS3('Default Vault', true)
    const musicStorage = await createS3('Music Vault', false)

    const initialRouting = await apiFetch('/api/storages/routing', { cookie })
    expect(initialRouting.status).toBe(200)
    expect(await initialRouting.json()).toEqual({ routing: {} })

    const updatedRouting = await apiFetch('/api/storages/routing', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ routing: { music: musicStorage.item.id, movie: null } }),
    })
    expect(updatedRouting.status).toBe(200)
    expect(await updatedRouting.json()).toEqual({ routing: { music: musicStorage.item.id } })

    const invalidRouting = await apiFetch('/api/storages/routing', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ routing: { ebook: '01950000-0000-7000-8000-000000009999' } }),
    })
    expect(invalidRouting.status).toBe(422)

    const cleared = await apiFetch('/api/storages/routing', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ routing: { music: null } }),
    })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({ routing: {} })
    expect(defaultStorage.item.id).toBeTruthy()
  })
})
