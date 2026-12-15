import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { issueStremioTicket } from '@server/modules/library/usecases/stremio-ticket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileVideo } from './library-fixtures'
import { sessionCookie, sessionInsert } from './sessions'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.stremio.test'

const testEnv = {
  ...env,
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

afterEach(() => vi.unstubAllGlobals())

function stubS3(keys: Set<string>) {
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = input instanceof Request ? input : new Request(input, init)
    const url = new URL(target.url)
    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
    const key = decodeURIComponent(url.pathname).replace(/^\/media\//, '')
    return new Response(null, { status: target.method === 'HEAD' && keys.has(key) ? 200 : 404 })
  })
}

function request(path: string, init?: RequestInit & { cookie?: string; secret?: string }) {
  const headers = new Headers(init?.headers)
  if (typeof init?.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  const url = path.startsWith('https://') ? path : `https://app.test${path}`
  const envForRequest = init?.secret ? { ...testEnv, connectorCredentialsSecret: init.secret } : testEnv
  return app.fetch(new Request(url, { ...init, headers }), envForRequest, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext)
}

async function signIn(label: string, role: 'admin' | 'user' = 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const now = new Date().toISOString()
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

async function installLink(cookie: string) {
  const res = await request('/api/stremio-addon', { cookie })
  expect(res.status).toBe(200)
  return (await res.json()) as { manifestUrl: string; installUrl: string }
}

async function createStorage() {
  const admin = await signIn('stremio-admin', 'admin')
  const res = await request('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: `Stremio S3 ${crypto.randomUUID()}`,
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media',
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_STREMIO', secretAccessKey: 'SECRET_STREMIO' },
    }),
  })
  expect(res.status).toBe(201)
  return { admin, storageId: ((await res.json()) as { id: string }).id }
}

async function indexFile(
  storageId: string,
  input: { imdbId: string; mediaType: 'movie' | 'series'; season?: number; episode?: number; fileName: string },
) {
  const file = await fileVideo({
    storageId,
    tmdbId: Number(input.imdbId.slice(2)) + 1,
    mediaType: input.mediaType,
    season: input.season,
    episode: input.episode,
    fileName: input.fileName,
    sizeBytes: 60,
    imdbId: input.imdbId,
  })
  return file.objectKey
}

function uniqueImdbId() {
  return `tt${Math.floor(Math.random() * 1e9)}`
}

describe('the Stremio addon', () => {
  it('installs from the settings link and serves streams for films and series [spec: stremio/install]', async () => {
    const { storageId } = await createStorage()
    const user = await signIn('stremio-install')
    const link = await installLink(user.cookie)
    expect(link.manifestUrl).toMatch(/^https:\/\/app\.test\/stremio\/[A-Za-z0-9_-]{43}\/manifest\.json$/)
    expect(link.installUrl).toBe(link.manifestUrl.replace('https://', 'stremio://'))
    expect((await installLink(user.cookie)).manifestUrl).toBe(link.manifestUrl)

    const preflight = await request(link.manifestUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://web.stremio.com', 'Access-Control-Request-Method': 'GET' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*')

    const manifest = await request(link.manifestUrl, { headers: { Origin: 'https://web.stremio.com' } })
    expect(manifest.status).toBe(200)
    expect(manifest.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await manifest.json()).toMatchObject({
      id: 'cc.tftt.airtrove',
      resources: ['stream'],
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
    })

    const base = link.manifestUrl.replace(/\/manifest\.json$/, '')
    const filmId = uniqueImdbId()
    const showId = uniqueImdbId()
    await indexFile(storageId, { imdbId: filmId, mediaType: 'movie', fileName: 'Sintel (2010).mp4' })
    await indexFile(storageId, {
      imdbId: showId,
      mediaType: 'series',
      season: 1,
      episode: 2,
      fileName: 'Show.S01E02.mkv',
    })

    const film = await request(`${base}/stream/movie/${filmId}.json`, {
      headers: { Origin: 'https://web.stremio.com' },
    })
    expect(film.status).toBe(200)
    expect(film.headers.get('Access-Control-Allow-Origin')).toBe('*')
    const filmStreams = ((await film.json()) as { streams: Array<{ name: string; url: string }> }).streams
    expect(filmStreams).toHaveLength(1)
    expect(filmStreams[0]?.name).toContain('⚡ 已缓存')

    const episode = await request(`${base}/stream/series/${encodeURIComponent(`${showId}:1:2`)}.json`)
    expect(((await episode.json()) as { streams: unknown[] }).streams).toHaveLength(1)
    const otherEpisode = await request(`${base}/stream/series/${showId}:1:3.json`)
    expect(otherEpisode.status).toBe(200)
    expect(await otherEpisode.json()).toEqual({ streams: [] })

    const unknown = await request(`/stremio/${'x'.repeat(43)}/manifest.json`)
    expect(unknown.status).toBe(401)
  })

  it('redirects a cached stream to a direct link from the storage [spec: stremio/cached-stream]', async () => {
    const { storageId } = await createStorage()
    const user = await signIn('stremio-cached')
    const base = (await installLink(user.cookie)).manifestUrl.replace(/\/manifest\.json$/, '')
    const imdbId = uniqueImdbId()
    const objectKey = await indexFile(storageId, { imdbId, mediaType: 'movie', fileName: 'Sintel (2010).mkv' })
    const held = new Set([objectKey])
    stubS3(held)

    const { streams } = (await (await request(`${base}/stream/movie/${imdbId}.json`)).json()) as {
      streams: Array<{ url: string; behaviorHints: { filename: string } }>
    }
    const cached = streams[0]
    expect(cached?.behaviorHints.filename).toBe('Sintel (2010).mkv')
    const play = await request(cached?.url as string)
    expect(play.status).toBe(302)
    const location = new URL(play.headers.get('Location') as string)
    expect(location.origin).toBe(MOCK_S3_ORIGIN)
    expect(decodeURIComponent(location.pathname)).toBe(`/media/${objectKey}`)
    expect(location.searchParams.get('X-Amz-Expires')).toBe('3600')

    const other = await signIn('stremio-cached-other')
    const otherBase = (await installLink(other.cookie)).manifestUrl.replace(/\/manifest\.json$/, '')
    const replayed = await request(`${otherBase}/play/${(cached?.url as string).split('/').pop()}`)
    expect(replayed.status).toBe(404)
    const tampered = await request(`${(cached?.url as string).slice(0, -2)}xx`)
    expect(tampered.status).toBe(404)

    held.clear()
    const again = await request(cached?.url as string, { headers: { Range: 'bytes=1000-' } })
    expect(again.status).toBe(302)
    expect(again.headers.get('Location')).toBe(play.headers.get('Location'))

    const goneImdbId = uniqueImdbId()
    await indexFile(storageId, { imdbId: goneImdbId, mediaType: 'movie', fileName: 'Gone (2010).mkv' })
    const goneStreams = (await (await request(`${base}/stream/movie/${goneImdbId}.json`)).json()) as {
      streams: Array<{ url: string }>
    }
    const gone = await request(goneStreams.streams[0]?.url as string)
    expect(gone.status).toBe(404)
  })

  it('rejects the old link once the token is reset, and the new link works [spec: stremio/token-reset]', async () => {
    const user = await signIn('stremio-reset')
    const old = await installLink(user.cookie)
    expect((await request(old.manifestUrl)).status).toBe(200)

    const reset = await request('/api/stremio-addon/tokens', { method: 'POST', cookie: user.cookie })
    expect(reset.status).toBe(201)
    const fresh = (await reset.json()) as { manifestUrl: string }
    expect(fresh.manifestUrl).not.toBe(old.manifestUrl)
    expect((await installLink(user.cookie)).manifestUrl).toBe(fresh.manifestUrl)
    const location = reset.headers.get('Location') as string
    const created = await request(location, { cookie: user.cookie })
    expect(created.status).toBe(200)
    expect(await created.json()).toMatchObject({ manifestUrl: fresh.manifestUrl })

    const rejected = await request(old.manifestUrl)
    expect(rejected.status).toBe(401)
    expect(await rejected.json()).toMatchObject({ title: 'The Stremio link is invalid or has been reset' })
    expect((await request(old.manifestUrl.replace('manifest.json', 'stream/movie/tt1.json'))).status).toBe(401)
    expect((await request(fresh.manifestUrl)).status).toBe(200)
    const token = fresh.manifestUrl.split('/').at(-2) as string
    const stored = await env.DB.prepare(
      "SELECT * FROM app_passwords WHERE kind = 'stremio' AND user_id = ? AND deleted_at IS NULL",
    )
      .bind(user.userId)
      .first()
    expect(stored).not.toBeNull()
    expect(JSON.stringify(stored)).not.toContain(token)
    await request('/api/stremio-addon/tokens', { method: 'POST', cookie: user.cookie })
    expect((await request(location, { cookie: user.cookie })).status).toBe(404)
  })

  it('keeps the settings install link working after the instance secret changes [spec: stremio/secret-change]', async () => {
    const user = await signIn('stremio-secret-change')
    const oldSecret = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const oldRes = await request('/api/stremio-addon', { cookie: user.cookie, secret: oldSecret })
    expect(oldRes.status).toBe(200)
    const oldLink = (await oldRes.json()) as { manifestUrl: string }
    expect((await request(oldLink.manifestUrl, { secret: oldSecret })).status).toBe(200)

    const updatedLink = await installLink(user.cookie)
    expect(updatedLink.manifestUrl).not.toBe(oldLink.manifestUrl)
    expect((await request(updatedLink.manifestUrl)).status).toBe(200)
    expect((await request(oldLink.manifestUrl)).status).toBe(401)
  })

  it('refuses a new stream once the user has the limit downloading [spec: stremio/concurrency-limit]', async () => {
    const { admin } = await createStorage()
    const downloader = await request('/api/downloaders', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({
        description: 'Agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    expect(downloader.status).toBe(201)
    const downloaderId = ((await downloader.json()) as { id: string }).id
    const user = await signIn('stremio-limit')
    const base = (await installLink(user.cookie)).manifestUrl.replace(/\/manifest\.json$/, '')
    const deps = createDeps(testEnv)
    const running = ['1', '2'].map((digit) => digit.repeat(40))
    for (const infoHash of running) {
      await insertRunningStream(user.userId, downloaderId, infoHash)
    }
    expect(
      (await deps.downloadsRepo.listByIdempotencyPrefix(user.userId, 'stremio:', ['submitted', 'running'])).length,
    ).toBe(2)

    const ticket = await issueStremioTicket(RESOURCE_REF_SECRET, {
      kind: 'live',
      userId: user.userId,
      magnet: `magnet:?xt=urn:btih:${'3'.repeat(40)}`,
      infoHash: '3'.repeat(40),
      mediaKey: 'tmdb:movie:45745',
      title: 'Sintel 2010',
      season: null,
      episode: null,
    })
    const refused = await request(`${base}/live/${ticket}`, { headers: { Range: 'bytes=0-' } })
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({
      title: 'Too many streams are downloading',
      detail: expect.stringContaining('You already have 2 streams downloading'),
    })
    expect((await deps.downloadsRepo.listByIdempotencyPrefix(user.userId, `stremio:${'3'.repeat(40)}:`)).length).toBe(0)
  })
})

async function insertRunningStream(userId: string, downloaderId: string, infoHash: string) {
  const deps = createDeps(testEnv)
  const now = new Date().toISOString()
  const created = await deps.downloadsRepo.create({
    id: crypto.randomUUID(),
    userId,
    idempotencyKey: `stremio:${infoHash}:1`,
    requestHash: 'hash',
    resourceRef: `magnet:?xt=urn:btih:${infoHash}`,
    resourceKind: 'release',
    resourceKey: 'tmdb:movie:45745',
    downloaderId,
    storageId: null,
    infoHash,
    spec: { sourceType: 'magnet', uri: `magnet:?xt=urn:btih:${infoHash}` },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    totalBytes: null,
    downloadBps: 0,
    storageUploadBps: 0,
    resultObjectId: null,
    resultName: null,
    resultTargetFolder: null,
    leftOutFiles: [],
    error: null,
    suspensionCreatedAt: null,
    cancellationCreatedAt: null,
    downloaderNodeId: null,
    queueReason: null,
    isAutoRouted: false,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    requestId: null,
    forUserId: null,
    indexerId: null,
  })
  expect(created).toBe(true)
}
