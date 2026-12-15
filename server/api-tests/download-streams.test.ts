import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { openDownloadStream, startStreamingDownload } from '@server/modules/acquisition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { onePage } from './pagination'
import { sessionCookie, sessionInsert } from './sessions'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.stream.test'
const PIECE_LENGTH = 16
const TORRENT = Uint8Array.from({ length: 70 }, (_, i) => (i * 7 + 3) % 256)
const LAYOUT = {
  pieceLength: PIECE_LENGTH,
  pieceCount: Math.ceil(TORRENT.length / PIECE_LENGTH),
  totalBytes: TORRENT.length,
  files: [
    { index: 0, path: 'Sintel/poster.jpg', offset: 0, length: 10 },
    { index: 1, path: 'Sintel/Sintel.mp4', offset: 10, length: 60 },
  ],
}
const FILM = TORRENT.slice(10)

const testEnv = {
  ...env,
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (typeof init?.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext)
}

async function signIn(label: string, role: 'admin' | 'user' = 'admin') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, label, `${label}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

function stubS3() {
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      return new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>')
    }
    if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
      return new Response(null, { headers: { ETag: '"part-1"' } })
    }
    if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      return new Response(
        '<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>',
      )
    }
    if (request.method === 'HEAD') return new Response(null, { status: 200 })
    return new Response('Unhandled mock S3 route', { status: 404 })
  })
}

function connectAgent(ws: WebSocket) {
  const assignments: Array<{ downloadId: string; uploadToken: string; stream?: { fileIdx: number } }> = []
  const wants: Array<{ downloadId: string; fileIdx: number; offset: number; length: number }> = []
  let serveWants = true
  const uploads = new Set<Promise<void>>()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.type === 'task.assign') assignments.push(message as (typeof assignments)[number])
    if (message.type !== 'stream.want') return
    const want = message as (typeof wants)[number]
    wants.push(want)
    const assignment = assignments.find((candidate) => candidate.downloadId === want.downloadId)
    if (!serveWants || !assignment) return
    const file = LAYOUT.files.find((candidate) => candidate.index === want.fileIdx)
    if (!file) return
    const first = Math.floor((file.offset + want.offset) / PIECE_LENGTH)
    const upload = (async () => {
      for (let piece = first; piece < LAYOUT.pieceCount; piece++) {
        await uploadPiece(want.downloadId, assignment.uploadToken, piece)
      }
    })()
    uploads.add(upload)
    void upload.finally(() => uploads.delete(upload))
  })
  return {
    assignments,
    wants,
    pause: () => {
      serveWants = false
    },
    settled: async () => {
      while (uploads.size > 0) await Promise.all(uploads)
    },
  }
}

function uploadPiece(downloadId: string, uploadToken: string, piece: number, body = pieceBytes(piece)) {
  return apiFetch(`/api/downloads/${downloadId}/stream-pieces/${piece}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${uploadToken}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(body.length),
    },
    body,
  })
}

function pieceBytes(piece: number) {
  return TORRENT.slice(piece * PIECE_LENGTH, Math.min(TORRENT.length, (piece + 1) * PIECE_LENGTH))
}

async function configureInstance() {
  const admin = await signIn('stream-admin')
  const storageRes = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Media S3',
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media',
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_STREAM', secretAccessKey: 'SECRET_STREAM' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  const downloaderRes = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  const downloader = (await downloaderRes.json()) as { id: string }
  const wsRes = await connectNode(apiFetch, admin.cookie, downloader.id)
  expect(wsRes.status).toBe(101)
  const ws = wsRes.webSocket as WebSocket
  ws.accept()
  const agent = connectAgent(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  return { admin, storage, downloader, ws, agent }
}

async function startSintel(instance: Awaited<ReturnType<typeof configureInstance>>) {
  const infoHash = '08ada5a7a6183aae1e09d831df6748d566095a10'
  const { resourceRef } = await issueTorrentResourceRef(
    RESOURCE_REF_SECRET,
    instance.admin.userId,
    'tmdb:movie:45745',
    {
      id: `item-${crypto.randomUUID()}`,
      downloadTarget: null,
      title: 'Sintel (2010)',
      fileName: null,
      indexer: 'mock',
      size: TORRENT.length,
      seeders: 10,
      leechers: 1,
      files: 2,
      protocol: 'torrent',
      publishDate: '2026-11-30T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: `magnet:?xt=urn:btih:${infoHash}`,
      infoUrl: null,
      infoHash,
      categories: [],
      categoryIds: [],
      indexerFlags: [],
      imdbId: null,
      tmdbId: null,
      tvdbId: null,
    },
  )
  const created = await apiFetch('/api/downloads', {
    method: 'POST',
    cookie: instance.admin.cookie,
    headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
    body: JSON.stringify({ resourceRef, downloaderId: instance.downloader.id, storageId: instance.storage.id }),
  })
  expect(created.status).toBe(201)
  const { id } = (await created.json()) as { id: string }
  const assignment = await waitFor(async () => instance.agent.assignments.find((a) => a.downloadId === id) ?? null)
  instance.ws.send(JSON.stringify({ type: 'task.metadata', downloadId: id, infoHash, name: 'Sintel', ...LAYOUT }))
  await waitFor(async () => {
    const res = await apiFetch(`/api/downloads/${id}/files`, { cookie: instance.admin.cookie })
    const body = (await res.json()) as { items: unknown[] }
    return body.items.length > 0 ? true : null
  })
  return { downloadId: id, uploadToken: assignment.uploadToken }
}

async function storedPieces(downloadId: string) {
  return (await env.STREAM_BUFFER.list({ prefix: `downloads/${downloadId}/` })).objects.map((object) => object.key)
}

async function waitFor<T>(predicate: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('streaming a download while it downloads', () => {
  it('answers Range requests from the pieces the agent uploads when asked', async () => {
    const instance = await configureInstance()
    const { downloadId, uploadToken } = await startSintel(instance)
    const { cookie } = instance.admin

    const files = await apiFetch(`/api/downloads/${downloadId}/files`, { cookie })
    expect(await files.json()).toEqual({
      items: [
        {
          fileIdx: 1,
          path: 'Sintel/Sintel.mp4',
          sizeBytes: 60,
          links: { stream: `https://app.test/api/downloads/${downloadId}/files/1/stream` },
        },
      ],
      pagination: onePage(1),
    })

    const ranged = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, {
      cookie,
      headers: { Range: 'bytes=20-45' },
    })
    expect(instance.agent.wants[0]).toMatchObject({ downloadId, fileIdx: 1, offset: 6 })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('Content-Range')).toBe('bytes 20-45/60')
    expect(ranged.headers.get('Content-Length')).toBe('26')
    expect(ranged.headers.get('Content-Type')).toBe('video/mp4')
    expect(ranged.headers.get('Accept-Ranges')).toBe('bytes')
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(FILM.slice(20, 46))

    const suffix = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, {
      cookie,
      headers: { Range: 'bytes=-5' },
    })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('Content-Range')).toBe('bytes 55-59/60')
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(FILM.slice(55))

    const whole = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, { cookie })
    expect(whole.status).toBe(200)
    expect(whole.headers.get('Content-Length')).toBe('60')
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(FILM)

    const outside = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, {
      cookie,
      headers: { Range: 'bytes=60-' },
    })
    expect(outside.status).toBe(416)
    expect(outside.headers.get('Content-Range')).toBe('bytes */60')

    const wrongSize = await uploadPiece(downloadId, uploadToken, 0, new Uint8Array(3))
    expect(wrongSize.status).toBe(422)
    const otherUser = await signIn('stream-other', 'user')
    const foreign = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, { cookie: otherUser.cookie })
    expect(foreign.status).toBe(404)
  })

  it('deletes the buffered pieces once the download is archived and then redirects to the storage', async () => {
    stubS3()
    const instance = await configureInstance()
    const { downloadId, uploadToken } = await startSintel(instance)
    const { cookie } = instance.admin
    const played = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, { cookie })
    expect(played.status).toBe(200)
    await played.arrayBuffer()
    await instance.agent.settled()
    expect(await storedPieces(downloadId)).toHaveLength(LAYOUT.pieceCount)

    const auth = { Authorization: `Bearer ${uploadToken}` }
    const manifest = await apiFetch(`/api/downloads/${downloadId}/manifest`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ files: [{ path: 'Sintel (2010).mp4', sizeBytes: 60, fileIdx: 1 }] }),
    })
    expect(manifest.status).toBe(200)
    const {
      files: [{ upload: session }],
    } = (await manifest.json()) as { files: Array<{ upload: { id: string; objectKey: string } }> }
    const completion = await apiFetch(`/api/downloads/${downloadId}/uploads/${session.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: '"part-1"' }] }),
    })
    expect(completion.status).toBe(201)

    expect(await storedPieces(downloadId)).toEqual([])
    const replay = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, { cookie, redirect: 'manual' })
    expect(replay.status).toBe(302)
    const location = new URL(replay.headers.get('Location') ?? '')
    expect(`${location.origin}${decodeURIComponent(location.pathname)}`).toBe(
      `${MOCK_S3_ORIGIN}/media/${session.objectKey}`,
    )
    expect(location.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
    const late = await uploadPiece(downloadId, uploadToken, 0)
    expect(late.status).toBe(409)
  })

  it('asks the agent again for a piece while a player waits for it', async () => {
    const instance = await configureInstance()
    const { downloadId } = await startSintel(instance)
    instance.agent.pause()

    const opened = openDownloadStream(
      createDeps(testEnv),
      CREDENTIALS_SECRET,
      { viewer: { userId: instance.admin.userId, isAdmin: true }, downloadId, fileIdx: 1, range: 'bytes=20-45' },
      { pieceWaitMs: 1_000, wantRefreshMs: 100 },
    )
    await expect(opened).rejects.toMatchObject({ reason: 'piece-timeout' })
    expect(instance.agent.wants.length).toBeGreaterThanOrEqual(3)
    const [firstWant] = instance.agent.wants
    expect(firstWant).toEqual({
      type: 'stream.want',
      downloadId,
      readerId: expect.any(String),
      fileIdx: 1,
      offset: 6,
      length: 32 * 1024 * 1024,
    })
    for (const want of instance.agent.wants) expect(want).toEqual(firstWant)
  })

  it('deletes the buffered pieces of a canceled download at once', async () => {
    const instance = await configureInstance()
    const { downloadId } = await startSintel(instance)
    const { cookie } = instance.admin
    const played = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, {
      cookie,
      headers: { Range: 'bytes=0-9' },
    })
    await played.arrayBuffer()
    await instance.agent.settled()
    expect((await storedPieces(downloadId)).length).toBeGreaterThan(0)

    const canceled = await apiFetch(`/api/downloads/${downloadId}/cancellation`, { method: 'PUT', cookie })
    expect(canceled.status).toBe(201)
    expect(await storedPieces(downloadId)).toEqual([])
    const after = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, { cookie })
    expect(after.status).toBe(409)
  })

  it('answers with a clear error when the agent is offline', async () => {
    const instance = await configureInstance()
    const { downloadId } = await startSintel(instance)
    instance.agent.pause()
    instance.ws.close(1000, 'gone')
    await waitFor(async () => {
      const res = await apiFetch(`/api/downloaders/${instance.downloader.id}/health`, { cookie: instance.admin.cookie })
      return ((await res.json()) as { status: string }).status === 'offline' ? true : null
    })
    const res = await apiFetch(`/api/downloads/${downloadId}/files/1/stream`, { cookie: instance.admin.cookie })
    expect(res.status).toBe(503)
  })
})

describe('starting a stream', () => {
  it('downloads a magnet on a connected Airtrove downloader with the file fetched first', async () => {
    const instance = await configureInstance()
    await waitFor(async () => {
      const res = await apiFetch(`/api/downloaders/${instance.downloader.id}/health`, { cookie: instance.admin.cookie })
      return ((await res.json()) as { status: string }).status === 'online' ? true : null
    })
    const deps = createDeps(testEnv)
    const actor = { userId: instance.admin.userId, isAdmin: true }
    const input = { infoHash: '08ADA5A7A6183AAE1E09D831DF6748D566095A10', fileIdx: 1, title: 'Sintel' }

    const started = await startStreamingDownload(deps, testEnv, actor, 'stream:sintel', input)
    expect(started).toMatchObject({
      status: 'submitted',
      downloaderId: instance.downloader.id,
      storageId: instance.storage.id,
      infoHash: '08ada5a7a6183aae1e09d831df6748d566095a10',
      spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10' },
    })
    const assignment = await waitFor(
      async () => instance.agent.assignments.find((candidate) => candidate.downloadId === started.id) ?? null,
    )
    expect(assignment.stream).toEqual({ fileIdx: 1 })

    const again = await startStreamingDownload(deps, testEnv, actor, 'stream:sintel', input)
    expect(again.id).toBe(started.id)
    await expect(
      startStreamingDownload(deps, testEnv, actor, 'stream:sintel', { ...input, fileIdx: 2 }),
    ).rejects.toThrow('Idempotency-Key was reused')
  })
})
