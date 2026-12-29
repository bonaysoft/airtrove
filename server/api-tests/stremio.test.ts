import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { issueStremioTicket } from '@server/modules/library/usecases/stremio-ticket'
import { encryptConnectorPayload } from '@server/modules/platform'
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

  it('serves a Quark film offered only as HLS as a playlist read through the Worker [spec: stremio/quark-hls]', async () => {
    const storageId = crypto.randomUUID()
    const sealed = await encryptConnectorPayload(CREDENTIALS_SECRET, { driveSession: '__pus=quark-secret' })
    await env.DB.prepare(
      `INSERT INTO storages
         (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
          is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
          is_failure_alerted, created_at, updated_at, deleted_at)
       VALUES (?, 'Quark', 'quark', 'https://pan.quark.cn', '', 'auto', NULL, NULL, ?, '{}', 0, 1, 'online',
               NULL, NULL, 0, 0, ?, ?, NULL)`,
    )
      .bind(storageId, sealed, Date.now(), Date.now())
      .run()
    const imdbId = uniqueImdbId()
    await fileVideo({
      storageId,
      tmdbId: 872585,
      mediaType: 'movie',
      fileName: 'Oppenheimer (2023).mp4',
      objectKey: 'Oppenheimer (2023).mp4',
      imdbId,
    })
    const user = await signIn('stremio-quark-hls')
    const base = (await installLink(user.cookie)).manifestUrl.replace(/\/manifest\.json$/, '')

    const upstream: Request[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      upstream.push(request)
      const url = new URL(request.url)
      if (url.pathname === '/1/clouddrive/file/sort') {
        const list = [{ fid: 'film', file_name: 'Oppenheimer (2023).mp4', file: true, size: 4_700_000_000 }]
        return Response.json({ status: 200, code: 0, data: { list }, metadata: { _total: 1, _page: 1, _size: 100 } })
      }
      if (url.pathname === '/1/clouddrive/file/v2/play') {
        return Response.json({
          status: 200,
          code: 0,
          data: {
            video_list: [
              {
                resolution: 'low',
                video_info: { url: 'https://video-play-p-zb.pds.quark.cn/film/media.m3u8?auth_key=one' },
              },
            ],
          },
        })
      }
      if (url.pathname === '/film/media.m3u8') {
        return new Response('#EXTM3U\n#EXTINF:6.0,\nseg-0.ts?auth_key=one\n#EXT-X-ENDLIST')
      }
      if (url.pathname === '/film/seg-0.ts') {
        return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } })
      }
      throw new Error(`Unexpected upstream call: ${url.href}`)
    })

    const { streams } = (await (await request(`${base}/stream/movie/${imdbId}.json`)).json()) as {
      streams: Array<{ url: string }>
    }
    const playUrl = streams[0]?.url as string
    const playlist = await request(playUrl)
    expect(playlist.status).toBe(200)
    expect(playlist.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl')
    const body = await playlist.text()
    expect(body).toContain(`${new URL(playUrl).origin}/stremio/`)
    expect(body).toContain('/hls/0')
    expect(body).not.toMatch(/auth_key|quark|sign=/)

    const segment = await request(`${playUrl}/hls/0`)
    expect(segment.status).toBe(200)
    expect(segment.headers.get('Content-Type')).toBe('video/mp2t')
    expect(await segment.text()).toBe('segment')
    expect(upstream.at(-1)?.url).toBe('https://video-play-p-zb.pds.quark.cn/film/seg-0.ts?auth_key=one')
    expect(upstream.at(-1)?.headers.get('Cookie')).toContain('__pus=quark-secret')
  })

  it('answers a UC playback refusal on a Stremio play link with a conflict problem [spec: cloud-drives/uc-playback-refused]', async () => {
    const storageId = crypto.randomUUID()
    const sealed = await encryptConnectorPayload(CREDENTIALS_SECRET, {
      driveSession: '__uid=private; __puus=old',
    })
    await env.DB.prepare(
      `INSERT INTO storages
         (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
          is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
          is_failure_alerted, created_at, updated_at, deleted_at)
       VALUES (?, 'UC', 'uc', 'https://drive.uc.cn', '', 'auto', NULL, NULL, ?, '{}', 0, 1, 'online',
               NULL, NULL, 0, 0, ?, ?, NULL)`,
    )
      .bind(storageId, sealed, Date.now(), Date.now())
      .run()
    const imdbId = uniqueImdbId()
    await fileVideo({
      storageId,
      tmdbId: 872585,
      mediaType: 'movie',
      fileName: 'Oppenheimer (2023).mp4',
      objectKey: 'Oppenheimer (2023).mp4',
      sizeBytes: 100,
      imdbId,
    })
    const user = await signIn('stremio-uc-refused')
    const base = (await installLink(user.cookie)).manifestUrl.replace(/\/manifest\.json$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/1/clouddrive/file/sort') {
        const list = [{ fid: 'film', file_name: 'Oppenheimer (2023).mp4', file: true, size: 100 }]
        return Response.json({ status: 200, code: 0, data: { list }, metadata: { _total: 1, _page: 1, _size: 100 } })
      }
      if (url.pathname === '/1/clouddrive/file/download') {
        return Response.json({
          status: 200,
          code: 0,
          data: [{ fid: 'film', download_url: 'https://dl.uc.cn/film.mp4?ticket=one' }],
        })
      }
      if (url.pathname === '/film.mp4') {
        return new Response('UC advert clip', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-999/15340287', 'Content-Type': 'video/mp4' },
        })
      }
      if (url.pathname === '/1/clouddrive/file/v2/play') {
        return new Response(JSON.stringify({ status: 400, code: 21002, message: 'video is transcoding [转码中]' }), {
          status: 400,
        })
      }
      throw new Error(`Unexpected upstream call: ${url.href}`)
    })

    const { streams } = (await (await request(`${base}/stream/movie/${imdbId}.json`)).json()) as {
      streams: Array<{ url: string }>
    }
    const play = await request(streams[0]?.url as string)
    expect(play.status).toBe(409)
    expect(play.headers.get('Content-Type')).toBe('application/problem+json')
    const text = await play.text()
    expect(text).not.toContain('UC advert clip')
    expect(JSON.parse(text)).toMatchObject({
      type: expect.stringMatching(/\/problems\/uc-playback-refused$/u),
      detail:
        "This UC account can't play this file outside UC. UC may still be preparing a version that can: try again in a few minutes.",
    })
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

  it('says how many streams run and the limit when a lowered limit refuses another one [spec: stremio/concurrency-limit]', async () => {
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
    const user = await signIn('stremio-lowered-limit')
    const base = (await installLink(user.cookie)).manifestUrl.replace(/\/manifest\.json$/, '')
    const deps = createDeps(testEnv)
    for (const digit of ['1', '2']) {
      await insertRunningStream(user.userId, downloaderId, digit.repeat(40))
    }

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
    const limitedEnv = { ...testEnv, settings: { ...testEnv.settings, stremioLiveStreamLimit: 1 } }
    const refused = await app.fetch(
      new Request(`${base}/live/${ticket}`, { headers: { Range: 'bytes=0-' } }),
      limitedEnv,
      {
        waitUntil: () => undefined,
        passThroughOnException: () => undefined,
        props: {},
      } as unknown as ExecutionContext,
    )
    expect(refused.status).toBe(429)
    const body = (await refused.json()) as { type: string; title: string; detail: string }
    expect(body.type).toMatch(/\/problems\/stream-limit-reached$/u)
    expect(body.title).toBe('Too many streams are downloading')
    expect(body.detail).toBe(
      'You already have 2 streams downloading, and the limit is 1. Wait for one to finish, or cancel one in Downloads.',
    )
    expect((await deps.downloadsRepo.listByIdempotencyPrefix(user.userId, `stremio:${'3'.repeat(40)}:`)).length).toBe(0)
    const still = await deps.downloadsRepo.listByIdempotencyPrefix(user.userId, 'stremio:', ['running'])
    expect(still).toHaveLength(2)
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
    resourceKey: 'tmdb:movie:45745',
    downloaderId,
    storageId: null,
    infoHash,
    spec: { sourceType: 'magnet', uri: `magnet:?xt=urn:btih:${infoHash}` },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: null,
    downloadBps: 0,
    storageUploadBps: 0,
    connections: null,
    seeders: null,
    failureCode: null,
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
