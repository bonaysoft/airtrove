import { createExecutionContext, env } from 'cloudflare:test'
import { Buffer } from 'node:buffer'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { jobHandlers } from '@server/job-handlers'
import { refileUnfiledUploads } from '@server/modules/acquisition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import {
  albumKey,
  artistKey,
  bookKey,
  type CatalogKey,
  type FilePlacement,
  movieKey,
  PROVIDERS,
  refreshLibraryMetadata,
  searchSubtitles,
} from '@server/modules/library'
import { albumTrackKey } from '@server/modules/library/domain/item-keys'
import { encryptConnectorPayload, runJob } from '@server/modules/platform'
import { backfillMusicArtwork, reconcileCollections } from '@server/modules/shelf'
import { bookWork } from '@server/test-support/composed-books'
import worker from '@server/worker'
import { airMetaKey } from '@shared/media-key'
import type { CreatedAppPassword } from '@shared/types/identity'
import type { StorageScan, StorageScanFile, StorageScanFileCandidate, StorageUsageReport } from '@shared/types/library'
import type { CollectionDetails, Collections, PlaylistDetails, Playlists } from '@shared/types/shelf'
import type { StorageDirectories } from '@shared/types/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { albumAnswer, artistAnswer, genreAnswer, mb } from './airmeta-answers'
import { fileObject, fileVideo, testLibrary, testShelf } from './library-fixtures'
import { connectNode } from './node-session'
import { onePage } from './pagination'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

beforeEach(seedProLicense)

const CREDENTIALS_SECRET = env.connectorCredentialsSecret
const RESOURCE_REF_SECRET = env.downloadResourceRefSecret
const MOCK_S3_ORIGIN = 'https://s3.jellyfin.test'
const SERVER = 'https://app.test/jellyfin'
const TICKS_PER_MINUTE = 60 * 10_000_000

const testEnv = {
  ...env,
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

afterEach(() => vi.unstubAllGlobals())

async function runStorageScan(jobId: string) {
  const deps = createDeps(testEnv)
  for (let page = 0; page < 20; page += 1) {
    await runJob(deps, jobId, jobHandlers(testEnv, deps))
    const job = await deps.jobsRepo.get(jobId)
    if (job?.status !== 'queued') return
  }
  throw new Error('The storage scan did not finish.')
}

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

function jellyfinClient(deviceId: string) {
  const authorization = (token?: string) =>
    `MediaBrowser Client="Infuse", Device="${deviceId}", DeviceId="${deviceId}", Version="8.0"${token ? `, Token="${token}"` : ''}`
  let token: string | undefined
  const request = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    headers.set('X-Emby-Authorization', authorization(token))
    if (init?.body) headers.set('content-type', 'application/json')
    return worker.fetch(
      new Request(`${SERVER}${path}`, { ...init, headers, redirect: 'manual' }),
      testEnv,
      createExecutionContext(),
    )
  }
  return {
    request,
    async signIn(username: string, password: string) {
      const res = await request('/Users/AuthenticateByName', {
        method: 'POST',
        body: JSON.stringify({ Username: username, Pw: password }),
      })
      if (res.status === 200) {
        const body = (await res.json()) as { AccessToken: string; User: { Id: string } }
        token = body.AccessToken
        return { status: res.status, userId: body.User.Id }
      }
      return { status: res.status, userId: null }
    },
  }
}

async function signIn(label: string, role: 'admin' | 'user', userId: string = crypto.randomUUID()) {
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, label, `${label}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, name: label, cookie: await sessionCookie(token) }
}

async function createAppPassword(cookie: string) {
  const res = await apiFetch('/api/app-passwords', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ name: 'Living room TV' }),
  })
  expect(res.status).toBe(201)
  const created = (await res.json()) as CreatedAppPassword
  const read = await apiFetch(new URL(res.headers.get('Location') as string).pathname, { cookie })
  expect(read.status).toBe(200)
  const { password: _password, ...withoutSecret } = created
  expect(await read.json()).toEqual(withoutSecret)
  return created
}

function stubUpstreams(
  stored: Record<string, number> = {},
  extra?: (url: URL, request: Request) => Response | Promise<Response> | null,
) {
  const objects = new Map(Object.entries(stored))
  const uploads = new Map<string, string>()
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === '/api/music/genres') return genreAnswer()
    const handled = await extra?.(url, request)
    if (handled) return handled
    if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [] })
    if (url.hostname === 'api.themoviedb.org') return tmdb(url)
    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
    const key = decodeURIComponent(url.pathname.replace(/^\/media\/?/u, ''))
    if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const contents = [...objects]
        .filter(([objectKey]) => objectKey.startsWith(prefix))
        .map(([objectKey, size]) => `<Contents><Key>${objectKey}</Key><Size>${size}</Size></Contents>`)
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join('')}</ListBucketResult>`)
    }
    if (request.method === 'HEAD') return new Response(null, { status: objects.has(key) ? 200 : 404 })
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = `up-${crypto.randomUUID()}`
      uploads.set(uploadId, key)
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      )
    }
    if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
      return new Response(null, { headers: { ETag: `"part-${url.searchParams.get('partNumber')}"` } })
    }
    if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      objects.set(uploads.get(url.searchParams.get('uploadId') ?? '') ?? key, 6)
      return new Response(
        '<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>',
      )
    }
    return new Response('Unhandled mock S3 route', { status: 404 })
  })
}

function flacFile(seconds: number): Uint8Array {
  const bytes = new Uint8Array(4096)
  const view = new DataView(bytes.buffer)
  bytes.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34])
  view.setUint16(8, 4096)
  view.setUint16(10, 4096)
  view.setBigUint64(18, (48_000n << 44n) | (15n << 36n) | BigInt(seconds * 48_000))
  bytes.set([0xff, 0xf8, 0xca, 0x08, 0x00, 0x28], 42)
  return bytes
}

function mp3At32KbpsWithInfoFrameAt64Kbps(): Uint8Array {
  const header = (bitrateIndex: number) => 0xfff3_0000 | (bitrateIndex << 12) | (3 << 6)
  const [infoBytes, frameBytes, frames] = [208, 104, 1225]
  const bytes = new Uint8Array(infoBytes + (frames - 1) * frameBytes)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, header(8))
  bytes.set([0x49, 0x6e, 0x66, 0x6f], 13)
  view.setUint32(17, 3)
  view.setUint32(21, frames)
  view.setUint32(25, bytes.length)
  for (let offset = infoBytes; offset < bytes.length; offset += frameBytes) view.setUint32(offset, header(4))
  return bytes
}

function tmdb(url: URL): Response {
  const path = url.pathname.replace(/^\/3/u, '')
  if (path.includes('/genre/')) return Response.json({ genres: [] })
  if (path.startsWith('/search/') && /mystery/iu.test(url.searchParams.get('query') ?? '')) {
    return Response.json({
      results:
        path === '/search/multi'
          ? [{ id: 550, media_type: 'movie', title: 'Fight Club', release_date: '1999-10-15', poster_path: '/fc.jpg' }]
          : [],
    })
  }
  if (path === '/search/multi') {
    const query = url.searchParams.get('query') ?? ''
    if (/inception/iu.test(query)) {
      return Response.json({
        results: [
          { id: 27205, media_type: 'movie', title: 'Inception', release_date: '2010-07-16', poster_path: '/in.jpg' },
        ],
      })
    }
    if (/game of thrones/iu.test(query)) {
      return Response.json({
        results: [
          {
            id: 1399,
            media_type: 'tv',
            name: 'Game of Thrones',
            first_air_date: '2011-04-17',
            poster_path: '/got.jpg',
          },
        ],
      })
    }
    return Response.json({ results: [] })
  }
  const routes: Record<string, unknown> = {
    '/movie/550/external_ids': { id: 550, imdb_id: 'tt0137523' },
    '/movie/27205/external_ids': { id: 27205, imdb_id: 'tt1375666' },
    '/tv/1399/external_ids': { id: 1399, imdb_id: 'tt0944947' },
    '/movie/550': {
      id: 550,
      title: 'Fight Club',
      release_date: '1999-10-15',
      runtime: 139,
      poster_path: '/fc.jpg',
      vote_average: 8.4,
      belongs_to_collection: { id: 1000, name: 'Mind Benders Collection' },
      external_ids: { imdb_id: 'tt0137523' },
    },
    '/tv/1399': {
      id: 1399,
      name: 'Game of Thrones',
      first_air_date: '2011-04-17',
      poster_path: '/got.jpg',
      external_ids: { imdb_id: 'tt0944947' },
    },
    '/tv/1399/season/1': {
      id: 3624,
      name: 'Season 1',
      season_number: 1,
      episodes: [
        { id: 63056, season_number: 1, episode_number: 1, name: 'Winter Is Coming', runtime: 62 },
        { id: 63057, season_number: 1, episode_number: 2, name: 'The Kingsroad', runtime: 56 },
      ],
    },
    '/search/movie': { results: [{ id: 27205 }] },
    '/movie/27205': {
      id: 27205,
      title: 'Inception',
      release_date: '2010-07-16',
      runtime: 148,
      belongs_to_collection: { id: 1000, name: 'Mind Benders Collection' },
      external_ids: { imdb_id: 'tt1375666' },
    },
    '/collection/1000': {
      id: 1000,
      name: 'Mind Benders Collection',
      overview: 'Films that bend the mind.',
      poster_path: '/mb.jpg',
      parts: [
        { id: 27205, title: 'Inception', release_date: '2010-07-16', poster_path: '/in.jpg' },
        { id: 550, title: 'Fight Club', release_date: '1999-10-15', poster_path: '/fc.jpg' },
        { id: 157336, title: 'Interstellar', release_date: '2014-11-05' },
        { id: 999001, title: 'Mind Benders 4', release_date: '2099-01-01' },
      ],
    },
  }
  return path in routes ? Response.json(routes[path]) : new Response('not found', { status: 404 })
}

function nextWsMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 5_000)
    ws.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer)
        resolve(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data as ArrayBuffer))
      },
      { once: true },
    )
  })
}

async function configureInstance(layout?: { prefix: string; directories: StorageDirectories }) {
  const admin = await signIn(`admin-${crypto.randomUUID().slice(0, 8)}`, 'admin')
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
  const storageRes = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Media S3',
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media',
      prefix: layout?.prefix ?? 'library',
      directories: layout?.directories,
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_JELLYFIN', secretAccessKey: 'SECRET_JELLYFIN' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  return { admin, storage }
}

function storageScans(instance: Awaited<ReturnType<typeof configureInstance>>) {
  const scanStorage = async () => {
    const created = await app.fetch(
      new Request('https://app.test/api/storage-scans', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: instance.admin.cookie },
        body: JSON.stringify({ storageId: instance.storage.id }),
      }),
      { ...testEnv, JOBS: { send: async () => undefined } },
    )
    const scan = (await created.json()) as StorageScan
    await runStorageScan(scan.id)
    return (await (
      await apiFetch(`/api/storage-scans/${scan.id}`, { cookie: instance.admin.cookie })
    ).json()) as StorageScan
  }
  const unidentified = async () =>
    (
      (await (
        await apiFetch(`/api/storage-scan-files?storageId=${instance.storage.id}`, { cookie: instance.admin.cookie })
      ).json()) as { items: StorageScanFile[] }
    ).items
  return { scanStorage, unidentified }
}

async function connectDownloader(cookie: string) {
  const downloaderRes = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloaderRes.status).toBe(201)
  const downloader = (await downloaderRes.json()) as { id: string }
  const wsRes = await connectNode(apiFetch, cookie, downloader.id)
  expect(wsRes.status).toBe(101)
  const ws = wsRes.webSocket as WebSocket
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  await welcome
  return { downloader, ws }
}

async function archiveRelease(
  instance: Awaited<ReturnType<typeof configureInstance>> & Awaited<ReturnType<typeof connectDownloader>>,
  release: { mediaKey: string; title: string; infoHash: string; fileName: string },
) {
  const { userId, cookie } = instance.admin
  const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, release.mediaKey, {
    id: `item-${release.infoHash}`,
    downloadTarget: null,
    title: release.title,
    fileName: null,
    indexer: 'mock',
    size: 6,
    seeders: 10,
    leechers: 1,
    files: 1,
    protocol: 'torrent',
    publishDate: '2026-11-30T00:00:00.000Z',
    downloadUrl: null,
    magnetUrl: `magnet:?xt=urn:btih:${release.infoHash}`,
    infoUrl: null,
    infoHash: release.infoHash,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
  })
  const assigned = nextWsMessage(instance.ws)
  const created = await apiFetch('/api/downloads', {
    method: 'POST',
    cookie,
    headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
    body: JSON.stringify({ resourceRef, downloaderId: instance.downloader.id, storageId: instance.storage.id }),
  })
  expect(created.status).toBe(201)
  const download = (await created.json()) as { id: string }
  const assignment = JSON.parse(await assigned) as { uploadToken: string }
  const auth = { Authorization: `Bearer ${assignment.uploadToken}` }
  const manifestRes = await apiFetch(`/api/downloads/${download.id}/manifest`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ files: [{ path: release.fileName, sizeBytes: 6 }] }),
  })
  expect(manifestRes.status).toBe(200)
  const {
    files: [{ upload: session }],
  } = (await manifestRes.json()) as {
    files: Array<{ upload: { id: string; objectKey: string; parts: Array<{ url: string }> } }>
  }
  const part = await fetch(session.parts[0].url, { method: 'PUT', body: 'abcdef' })
  const completion = await apiFetch(`/api/downloads/${download.id}/uploads/${session.id}/completion`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
  })
  expect(completion.status).toBe(201)
  return session.objectKey
}

interface JellyfinItem {
  Id: string
  Name: string
  Type: string
  ProviderIds: Record<string, string>
  IndexNumber?: number
  UserData?: { PlaybackPositionTicks: number }
}

async function listItems(client: ReturnType<typeof jellyfinClient>, userId: string, types: string) {
  const res = await client.request(`/Users/${userId}/Items?Recursive=true&IncludeItemTypes=${types}`)
  expect(res.status).toBe(200)
  return ((await res.json()) as { Items: JellyfinItem[] }).Items
}

async function play(client: ReturnType<typeof jellyfinClient>, itemId: string) {
  const info = await client.request(`/Items/${itemId}/PlaybackInfo`, { method: 'POST', body: '{}' })
  expect(info.status).toBe(200)
  const { MediaSources } = (await info.json()) as { MediaSources: Array<{ DirectStreamUrl: string }> }
  expect(MediaSources[0].DirectStreamUrl).toMatch(/^\/Videos\//u)
  return client.request(MediaSources[0].DirectStreamUrl)
}

describe('built-in Jellyfin server', () => {
  it('signs a client in with an app password until it is revoked [spec: jellyfin/app-password]', async () => {
    const person = await signIn(`viewer-${crypto.randomUUID().slice(0, 8)}`, 'user')
    const appPassword = await createAppPassword(person.cookie)
    expect(appPassword.password).toMatch(/^[a-z]{4}(?:-[a-z]{4}){4}$/u)

    const listed = await apiFetch('/api/app-passwords', { cookie: person.cookie })
    expect(((await listed.json()) as { items: unknown[] }).items).toEqual([
      { id: appPassword.id, name: 'Living room TV', lastUsedAt: null, createdAt: appPassword.createdAt },
    ])

    const client = jellyfinClient('tv-1')
    expect((await client.signIn(person.name, 'wrong-password')).status).toBe(401)
    expect((await client.signIn('someone-else', appPassword.password)).status).toBe(401)
    const signedIn = await client.signIn(person.name.toUpperCase(), appPassword.password)
    expect(signedIn).toEqual({ status: 200, userId: person.userId.replaceAll('-', '') })
    expect((await client.request('/Users/Me')).status).toBe(200)

    const revoked = await apiFetch(`/api/app-passwords/${appPassword.id}`, { method: 'DELETE', cookie: person.cookie })
    expect(revoked.status).toBe(204)
    expect((await client.request('/Users/Me')).status).toBe(401)
    expect((await jellyfinClient('tv-2').signIn(person.name, appPassword.password)).status).toBe(401)
  })

  it('serves the lyrics of a song to a Jellyfin client [spec: music/lyrics/jellyfin]', async () => {
    const recording = 'bb417a2d-761d-4be5-b8b2-6445f1237844'
    const silent = crypto.randomUUID()
    stubUpstreams({}, (url, request) => {
      const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.get('range') ?? '')
      if (url.origin === MOCK_S3_ORIGIN && url.pathname.endsWith('.flac') && range) {
        const [start, end] = [Number(range[1]), Number(range[2])]
        return new Response(new Uint8Array(end - start + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/100` },
        })
      }
      const asked = url.pathname.match(/^\/api\/music\/recordings\/([^/]+)\/lyrics$/u)
      if (!asked) return null
      if (asked[1] === mb(silent)) return new Response(null, { status: 404 })
      return Response.json({
        source: 'netease',
        sourceId: '287057',
        synced: true,
        text: '[00:01.00]逆光',
        checkedAt: new Date().toISOString(),
      })
    })
    const { admin, storage } = await configureInstance()
    const song = (id: string, title: string) =>
      fileObject(
        {
          collection: 'music',
          mediaInfo: { durationMs: 300000 },
          items: [
            {
              key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: mb(id) },
              card: { title, details: { creators: ['孙燕姿'] } },
            },
          ],
        },
        { storageId: storage.id, objectKey: `library/Music/${title}.flac` },
      )
    const sung = await song(recording, 'Backlight')
    const quiet = await song(silent, 'Quiet')
    const appPassword = await createAppPassword(admin.cookie)
    const client = jellyfinClient('finamp-1')
    const { userId } = await client.signIn(admin.name, appPassword.password)
    const hasLyrics = async (itemId: string) => {
      const res = await client.request(`/Users/${userId}/Items/${itemId}`)
      expect(res.status).toBe(200)
      return ((await res.json()) as { HasLyrics?: boolean }).HasLyrics
    }

    expect(await hasLyrics(quiet.itemId)).toBe(true)
    const lyrics = await client.request(`/Audio/${sung.itemId}/Lyrics`)
    expect(lyrics.status).toBe(200)
    expect(await lyrics.json()).toEqual({ Metadata: { IsSynced: true }, Lyrics: [{ Text: '逆光', Start: 10_000_000 }] })
    expect((await client.request(`/Audio/${quiet.itemId}/Lyrics`)).status).toBe(404)
    expect(await hasLyrics(sung.itemId)).toBe(true)
    expect(await hasLyrics(quiet.itemId)).toBe(false)
  })

  it.each([
    { format: 'flac', file: flacFile(215), seconds: 215 },
    { format: 'mp3', file: mp3At32KbpsWithInfoFrameAt64Kbps(), seconds: 32 },
  ])('reads the length of a $format track from its file and fills it in for tracks filed earlier [spec: jellyfin/track-duration]', async ({
    format,
    file,
    seconds,
  }) => {
    const ranges: string[] = []
    stubUpstreams({}, (url, request) => {
      const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.get('range') ?? '')
      if (url.origin !== MOCK_S3_ORIGIN || !url.pathname.endsWith(`.${format}`) || !range) return null
      ranges.push(range[0])
      const [start, end] = [Number(range[1]), Number(range[2])]
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${file.length}` },
      })
    })
    const { admin, storage } = await configureInstance()
    const track = (title: string): FilePlacement => ({
      collection: 'music',
      items: [
        {
          key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: mb(crypto.randomUUID()) },
          card: { title, details: { creators: ['Airtrove Fixture'] } },
        },
      ],
    })
    const objectKey = (title: string) => `library/Music/${title}.${format}`
    const earlier = await fileObject(track('Earlier'), {
      storageId: storage.id,
      objectKey: objectKey('Earlier'),
      sizeBytes: file.length,
    })
    const filed = await createDeps(testEnv).libraryCatalog.file(track('Filed'), {
      storageId: storage.id,
      key: objectKey('Filed'),
      path: objectKey('Filed'),
      name: `Filed.${format}`,
      sizeBytes: file.length,
    })
    expect(ranges.length).toBeGreaterThan(0)

    const appPassword = await createAppPassword(admin.cookie)
    const client = jellyfinClient(`finamp-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(admin.name, appPassword.password)
    const read = async (itemId: string) => {
      const res = await client.request(`/Users/${userId}/Items/${itemId}`)
      expect(res.status).toBe(200)
      return (await res.json()) as { Id: string; RunTimeTicks?: number; UserData: { Played: boolean } }
    }
    expect(await read(filed.itemId)).toMatchObject({ RunTimeTicks: seconds * 10_000_000 })
    const before = await read(earlier.itemId)
    expect(before.RunTimeTicks).toBeUndefined()
    expect((await client.request(`/Users/${userId}/PlayedItems/${before.Id}`, { method: 'POST' })).status).toBe(200)

    const repair = await app.fetch(
      new Request('https://app.test/api/background-tasks/repair-library-index/runs', {
        method: 'POST',
        headers: { cookie: admin.cookie },
      }),
      { ...testEnv, JOBS: { send: async () => undefined } },
    )
    expect(repair.status).toBe(201)
    const { id } = (await repair.json()) as { id: string }
    const deps = createDeps(testEnv)
    await runJob(deps, id, jobHandlers(testEnv, deps))
    expect((await deps.jobsRepo.get(id))?.status).toBe('succeeded')

    expect(await read(earlier.itemId)).toMatchObject({
      Id: before.Id,
      RunTimeTicks: seconds * 10_000_000,
      UserData: { Played: true },
    })
  })

  it('gives a client a GUID user id that it can send back in any notation [spec: jellyfin/guid-user-id]', async () => {
    const person = await signIn(`member-${crypto.randomUUID().slice(0, 8)}`, 'user', 'Xq7LbN2pR9sKdT4vW1yZ0aBcEfGhJmUo')
    const appPassword = await createAppPassword(person.cookie)

    const client = jellyfinClient('android-1')
    const { status, userId } = await client.signIn(person.name, appPassword.password)
    expect(status).toBe(200)
    expect(userId).toMatch(/^[0-9a-f]{32}$/u)

    const guid = userId as string
    const dashed = `${guid.slice(0, 8)}-${guid.slice(8, 12)}-${guid.slice(12, 16)}-${guid.slice(16, 20)}-${guid.slice(20)}`
    for (const id of [guid, dashed, dashed.toUpperCase()]) {
      expect((await client.request(`/Users/${id}/Views`)).status).toBe(200)
      expect((await client.request(`/Users/${id}`)).status).toBe(200)
    }
    const me = (await (await client.request('/Users/Me')).json()) as { Id: string }
    expect(me.Id).toBe(guid)
  })

  it('lets Jellyfin Desktop connect and tells it there is no web app [spec: jellyfin/desktop-connect]', async () => {
    const send = (url: string, init: RequestInit = {}) =>
      worker.fetch(new Request(url, { ...init, redirect: 'manual' }), testEnv, createExecutionContext())

    let finalUrl = SERVER
    for (let hops = 0; hops < 5; hops++) {
      const res = await send(finalUrl, { method: 'HEAD' })
      const location = res.headers.get('location')
      if (res.status < 300 || res.status >= 400 || !location) {
        expect(res.status).toBe(200)
        break
      }
      finalUrl = new URL(location, finalUrl).toString()
    }
    const finalPath = new URL(finalUrl).pathname
    const webAt = finalPath.toLowerCase().lastIndexOf('/web')
    expect(webAt).toBeGreaterThanOrEqual(0)
    const base = `${new URL(finalUrl).origin}${finalPath.slice(0, webAt)}`
    expect(base).toBe(SERVER)

    const info = await send(`${base}/System/Info/Public`)
    expect(info.status).toBe(200)
    expect(((await info.json()) as { Id?: string }).Id).toBeTruthy()

    const page = await send(finalUrl, { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    const html = await page.text()
    expect(html).toContain('这里没有 Jellyfin 网页版')
    expect(html).toContain(`<code>${SERVER}</code>`)
    for (const client of ['Infuse', 'VidHub', 'Swiftfin', 'Findroid']) expect(html).toContain(client)
    expect(html).toContain(
      `<script>if (typeof window.NativeShell === 'object') location.replace("${new URL(SERVER).origin}/")</script>`,
    )
    expect(await (await send(finalUrl, { headers: { 'accept-language': 'en-US' } })).text()).toContain(
      'There is no Jellyfin web app here',
    )

    expect((await send(`${SERVER}/web`)).headers.get('location')).toBe(`${SERVER}/web/`)
    expect((await send(`${SERVER}/`)).headers.get('location')).toBe(`${SERVER}/web/`)
    expect((await send(`${SERVER}/web/main.jellyfin.bundle.js`)).status).toBe(404)
    expect((await send(`${SERVER}/web/configurationpages`)).headers.get('content-type')).not.toContain('text/html')
  })

  it('shows and plays an archived film and episode without a scan [spec: jellyfin/archived-visible-without-scan]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    const movieKey = await archiveRelease(
      { ...instance, ...agent },
      {
        mediaKey: 'tmdb:movie:550',
        title: 'Fight.Club.1999.1080p',
        infoHash: '1'.repeat(40),
        fileName: 'Fight Club (1999).mkv',
      },
    )
    const episodeKey = await archiveRelease(
      { ...instance, ...agent },
      {
        mediaKey: 'tmdb:tv:1399',
        title: 'Game.of.Thrones.S01E01.1080p',
        infoHash: '2'.repeat(40),
        fileName: 'Game of Thrones - S01E01.mkv',
      },
    )

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('phone')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const items = await listItems(client, userId as string, 'Movie,Episode')
    const movie = items.find((item) => item.Type === 'Movie')
    const episode = items.find((item) => item.Type === 'Episode')
    expect(movie).toMatchObject({ Name: 'Fight Club', ProviderIds: { Tmdb: '550' } })
    expect(episode).toMatchObject({ Name: 'Winter Is Coming' })

    for (const [item, key] of [
      [movie, movieKey],
      [episode, episodeKey],
    ] as const) {
      const stream = await play(client, item?.Id as string)
      expect(stream.status).toBe(302)
      const location = new URL(stream.headers.get('Location') ?? '')
      expect(location.origin).toBe(MOCK_S3_ORIGIN)
      expect(decodeURIComponent(location.pathname)).toBe(`/media/${key}`)
      expect(location.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/u)
    }

    const started = await client.request('/Sessions/Playing', {
      method: 'POST',
      body: JSON.stringify({ ItemId: movie?.Id, PositionTicks: 0 }),
    })
    expect(started.status).toBe(204)
  })

  it('fetches a Chinese subtitle for a newly archived film and serves it to Jellyfin clients and the web player', async () => {
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7])
    const srt = new Uint8Array([
      ...new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n'),
      ...gbk,
      ...new TextEncoder().encode('\n'),
    ])
    const assrtCalls: string[] = []
    stubUpstreams({}, (url) => {
      if (url.hostname === 'api.assrt.net') {
        assrtCalls.push(url.pathname)
        if (url.pathname === '/v1/sub/search') {
          return Response.json({
            status: 0,
            sub: { subs: [{ id: 602333, videoname: 'Fight.Club.1999.1080p', lang: { langlist: { langchs: true } } }] },
          })
        }
        return Response.json({
          status: 0,
          sub: {
            subs: [
              {
                filename: 'Fight.Club.zip',
                filelist: [{ f: 'Fight.Club.1999.1080p.chs.srt', url: 'https://file.assrt.test/602333.srt' }],
              },
            ],
          },
        })
      }
      if (url.hostname === 'file.assrt.test') return new Response(srt)
      return null
    })
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    await archiveRelease(
      { ...instance, ...agent },
      {
        mediaKey: 'tmdb:movie:550',
        title: 'Fight.Club.1999.1080p',
        infoHash: '9'.repeat(40),
        fileName: 'Fight Club (1999).mkv',
      },
    )
    const turnedOn = await apiFetch('/api/subtitle-sources/assrt', {
      method: 'PATCH',
      cookie: instance.admin.cookie,
      headers: { 'content-type': 'application/merge-patch+json' },
      body: JSON.stringify({ apiKey: 'assrt-token', enabled: true }),
    })
    expect(turnedOn.status).toBe(200)
    await expect(turnedOn.json()).resolves.toMatchObject({ id: 'assrt', enabled: true, configured: true })

    const deps = createDeps(testEnv)
    await refileUnfiledUploads(deps)
    const files = await apiFetch('/api/media-files?tmdbId=550&mediaType=movie', { cookie: instance.admin.cookie })
    const fileId = ((await files.json()) as { items: Array<{ id: string }> }).items[0].id
    let fetchedOne = false
    for (let run = 0; run < 10 && !fetchedOne; run++) {
      await searchSubtitles(deps, CREDENTIALS_SECRET)
      const listed = await apiFetch(`/api/media-files/${fileId}/subtitles`, { cookie: instance.admin.cookie })
      fetchedOne = ((await listed.json()) as { items: unknown[] }).items.length > 0
    }
    expect(assrtCalls).toContain('/v1/sub/detail')

    const web = await apiFetch(`/api/media-files/${fileId}/subtitles`, { cookie: instance.admin.cookie })
    const { items } = (await web.json()) as {
      items: Array<{ label: string; language: string; links: { vtt: string } }>
    }
    expect(items).toEqual([expect.objectContaining({ label: '简体中文', language: 'chi', isDefault: true })])
    const vtt = await apiFetch(new URL(items[0].links.vtt).pathname, { cookie: instance.admin.cookie })
    expect(await vtt.text()).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n你好，世界\n')

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('subtitles-tv')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const movie = (await listItems(client, userId as string, 'Movie')).find((item) => item.ProviderIds.Tmdb === '550')
    const info = await client.request(`/Items/${movie?.Id}/PlaybackInfo`, { method: 'POST', body: '{}' })
    const { MediaSources } = (await info.json()) as {
      MediaSources: Array<{ MediaStreams: Array<{ Type: string; DisplayTitle: string; DeliveryUrl?: string }> }>
    }
    const subtitle = MediaSources.flatMap((source) => source.MediaStreams).find((stream) => stream.Type === 'Subtitle')
    expect(subtitle).toMatchObject({
      DisplayTitle: '简体中文',
      DeliveryUrl: expect.stringMatching(/\/Subtitles\/2\/Stream\.srt/u),
    })
    const stream = await client.request(subtitle?.DeliveryUrl as string)
    expect(stream.status).toBe(200)
    expect(await stream.text()).toContain('你好，世界')

    const coverage = await apiFetch('/api/subtitle-coverage', { cookie: instance.admin.cookie })
    const counts = (await coverage.json()) as { withChinese: number; external: number }
    expect(counts.withChinese).toBeGreaterThanOrEqual(1)
    expect(counts.external).toBeGreaterThanOrEqual(1)
  })

  it('resumes a title on another client where the first stopped [spec: playback/shared-progress]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    await archiveRelease(
      { ...instance, ...agent },
      {
        mediaKey: 'tmdb:movie:550',
        title: 'Fight.Club.1999.1080p',
        infoHash: '3'.repeat(40),
        fileName: 'Fight Club.mkv',
      },
    )
    const appPassword = await createAppPassword(instance.admin.cookie)
    const phone = jellyfinClient('phone')
    const { userId } = await phone.signIn(instance.admin.name, appPassword.password)
    const [movie] = await listItems(phone, userId as string, 'Movie')
    const halfway = 70 * TICKS_PER_MINUTE

    for (const [path, ticks] of [
      ['/Sessions/Playing', 0],
      ['/Sessions/Playing/Progress', halfway],
      ['/Sessions/Playing/Stopped', halfway],
    ] as const) {
      const res = await phone.request(path, {
        method: 'POST',
        body: JSON.stringify({ ItemId: movie.Id, PositionTicks: ticks }),
      })
      expect(res.status).toBe(204)
    }

    const tv = jellyfinClient('tv')
    await tv.signIn(instance.admin.name, appPassword.password)
    const resume = await tv.request(`/Users/${userId}/Items/Resume`)
    expect(resume.status).toBe(200)
    const { Items } = (await resume.json()) as { Items: JellyfinItem[] }
    expect(Items).toEqual([
      expect.objectContaining({ Id: movie.Id, UserData: expect.objectContaining({ PlaybackPositionTicks: halfway }) }),
    ])
  })

  it('files an identified recording without granting any album and leaves tied recordings unresolved [spec: library/standalone-recording]', async () => {
    const recording = 'b84701c8-9157-4e4e-a8a7-1f102a05d86d'
    const makeFlac = (title: string) => {
      const bytes = Buffer.alloc(4096)
      bytes.write('fLaC')
      bytes.writeUIntBE(34, 5, 3)
      bytes.writeUIntBE(44100 * 16, 18, 3)
      bytes.writeUIntBE(44100 * 250, 21, 5)
      const tags = [`TITLE=${title}`, 'ARTIST=By2', 'ALBUM=Source Soundtrack']
      bytes[42] = 132
      bytes.writeUInt32LE(tags.length, 50)
      let at = 54
      for (const tag of tags) {
        bytes.writeUInt32LE(Buffer.byteLength(tag), at)
        at += 4 + bytes.write(tag, at + 4)
      }
      bytes.writeUIntBE(at - 46, 43, 3)
      return bytes
    }
    const files = {
      'library/Music/By2/Source Soundtrack/01 I Know.flac': 4096,
      'library/Music/By2/Source Soundtrack/02 Other.flac': 4096,
    }
    stubUpstreams(files, (url, req) => {
      if (url.pathname === '/api/lookup/batch-reads')
        return Response.json(
          {
            responses: [
              { status: 200, body: { items: [], pagination: { page: 1, total: 0, totalPages: 0 }, degraded: false } },
            ],
          },
          { status: 201 },
        )
      if (url.pathname === '/api/music/albums')
        return Response.json({ items: [], pagination: { page: 1, total: 0, totalPages: 0 }, degraded: false })
      if (url.pathname === '/api/music/recordings') {
        const title = url.searchParams.get('q')
        const track = {
          airmetaId: mb(recording),
          recording,
          title,
          artists: [{ name: 'By2' }],
          length: 250000,
          album: { title: 'Another release', releaseGroup: crypto.randomUUID() },
        }
        const other = crypto.randomUUID()
        const items = title === 'Other' ? [track, { ...track, airmetaId: mb(other), recording: other }] : [track]
        return Response.json({ items, pagination: { page: 1, total: items.length, totalPages: 1 }, degraded: false })
      }
      if (url.origin === MOCK_S3_ORIGIN && url.pathname.endsWith('.flac') && req.method === 'GET') {
        const data = makeFlac(url.pathname.includes('Other') ? 'Other' : 'I Know')
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '')
        if (!range) return new Response(null, { status: 416 })
        const start = Number(range[1])
        const end = Number(range[2])
        return new Response(data.subarray(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/4096` },
        })
      }
      return null
    })
    const instance = await configureInstance()
    const { scanStorage, unidentified } = storageScans(instance)
    expect(await scanStorage()).toMatchObject({
      status: 'completed',
      addedCount: 1,
      unidentifiedCount: 1,
      failedCount: 0,
    })
    expect((await unidentified()).map((x) => x.path)).toEqual([Object.keys(files)[1]])
    const deps = createDeps(testEnv)
    const key = `airmeta:song:${mb(recording)}`
    expect(await deps.songsRepo.findByMediaKey(key)).toMatchObject({ mediaKey: key, held: true, album: null })
    const opts = { cookie: instance.admin.cookie }
    const songs = await (await apiFetch('/api/library-tracks', opts)).json()
    expect(songs).toMatchObject({
      items: [
        {
          title: 'I Know',
          artist: 'By2',
          albumKey: null,
          albumTitle: 'Source Soundtrack',
          songKey: key,
        },
      ],
    })
    expect(await (await apiFetch('/api/library-albums', opts)).json()).toMatchObject({ items: [] })
  })

  it('identifies films, series, music and books under the storage root when an administrator scans it [spec: library/scan-finds-files]', async () => {
    const releaseGroup = 'b1392450-e666-3926-a536-22c65f834433'
    const artist = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
    const okComputer = composedAlbum(releaseGroup, artist)
    const bookWork = {
      airmetaId: 'ol-OL893415W',
      work: 'OL893415W',
      title: 'Dune',
      localizedTitle: null,
      authors: [{ airmetaId: null, id: null, name: 'Frank Herbert' }],
      languages: ['eng'],
      firstPublishYear: 1965,
      coverUrl: null,
      isbns13: ['9780441013593'],
    }
    stubUpstreams(
      {
        'library/Movies/Inception (2010)/Inception (2010).mkv': 4_000,
        'library/Movies/Inception (2010)/movie.nfo': 10,
        'library/Series/Game of Thrones/Season 1/S01E01.mkv': 5_000,
        'library/Music/Radiohead/OK Computer/01 Airbag.flac': 3_000,
        'library/Books/Dune - Frank Herbert.epub': 2_000,
        'Elsewhere/Other (2001).mkv': 4_000,
      },
      (url) => {
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [] })
        if (url.pathname === '/api/music/albums') {
          return Response.json({
            items:
              url.searchParams.get('q') === 'OK Computer'
                ? [
                    {
                      airmetaId: mb(releaseGroup),
                      releaseGroup,
                      title: 'OK Computer',
                      names: [{ value: 'OK Computer', primary: true }],
                      aliases: [],
                      disambiguation: null,
                      artist: 'Radiohead',
                      artists: [{ airmetaId: mb(artist), mbid: artist, name: 'Radiohead' }],
                      firstReleaseDate: '1997-05-21',
                      primaryType: 'Album',
                      secondaryTypes: [],
                      imageUrl: null,
                      thumbnailUrl: null,
                      fallbackImageUrl: null,
                    },
                  ]
                : [],
            pagination: { page: 1, total: 1, totalPages: 1 },
            degraded: false,
          })
        }
        if (url.pathname === `/api/music/albums/${mb(releaseGroup)}`) return Response.json(okComputer)
        if (url.pathname === '/api/book/works') {
          const items = (url.searchParams.get('q') ?? '').startsWith('Dune') ? [bookWork] : []
          return Response.json({ items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } })
        }
        if (url.pathname === '/api/book/works/ol-OL893415W') {
          return Response.json({
            ...bookWork,
            requestedId: 'ol-OL893415W',
            degraded: false,
            originalTitle: null,
            description: null,
            subjects: ['Science fiction'],
            thumbnailUrl: null,
            pages: 412,
            publisher: null,
            series: null,
            translators: [],
            rating: null,
            editions: [],
          })
        }
        return null
      },
    )
    const instance = await configureInstance()

    const rejectedPath = await apiFetch('/api/storage-scans', {
      method: 'POST',
      cookie: instance.admin.cookie,
      body: JSON.stringify({ storageId: instance.storage.id, path: 'Movies' }),
    })
    expect(rejectedPath.status).toBe(422)
    const rejectedKind = await apiFetch('/api/storage-scans', {
      method: 'POST',
      cookie: instance.admin.cookie,
      body: JSON.stringify({ storageId: instance.storage.id, collectionType: 'movies' }),
    })
    expect(rejectedKind.status).toBe(422)

    const created = await app.fetch(
      new Request('https://app.test/api/storage-scans', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: instance.admin.cookie },
        body: JSON.stringify({ storageId: instance.storage.id }),
      }),
      { ...testEnv, JOBS: { send: async () => undefined } },
    )
    expect(created.status).toBe(201)
    const scan = (await created.json()) as StorageScan
    expect(scan).toMatchObject({ storageId: instance.storage.id, status: 'queued' })
    expect('path' in scan).toBe(false)
    expect('collectionType' in scan).toBe(false)
    await runStorageScan(scan.id)
    const finished = (await (
      await apiFetch(`/api/storage-scans/${scan.id}`, { cookie: instance.admin.cookie })
    ).json()) as StorageScan
    expect(finished).toMatchObject({
      status: 'completed',
      addedCount: 4,
      failedCount: 0,
      unidentifiedCount: 0,
      lastError: null,
    })
    const usage = (await (
      await apiFetch('/api/storage-usage', { cookie: instance.admin.cookie })
    ).json()) as StorageUsageReport
    expect(usage.storages.find((entry) => entry.storageId === instance.storage.id)?.byKind).toEqual({
      movie: 4_000,
      series: 5_000,
      music: 3_000,
      book: 2_000,
      unidentified: 0,
    })

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('tablet')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const movies = await listItems(client, userId as string, 'Movie')
    const inception = movies.find((item) => item.ProviderIds.Tmdb === '27205')
    expect(inception).toMatchObject({ Name: 'Inception' })
    expect(movies.some((item) => item.Name.startsWith('Other'))).toBe(false)
    const series = await listItems(client, userId as string, 'Series')
    expect(series.find((item) => item.ProviderIds.Tmdb === '1399')).toMatchObject({ Name: 'Game of Thrones' })
    const [album] = await listItems(client, userId as string, 'MusicAlbum')
    expect(album).toMatchObject({
      Name: 'OK Computer',
      ProviderIds: {
        MusicBrainzReleaseGroup: releaseGroup,
        MusicBrainzAlbum: okComputer.preferredRelease?.mbid,
      },
    })
    const airbag = (await listItems(client, userId as string, 'Audio')).find((item) => item.Name === 'Airbag')
    expect(airbag?.ProviderIds).toMatchObject({ MusicBrainzRecording: okComputer.tracks[0].recording })
    const radiohead = (await listItems(client, userId as string, 'MusicArtist')).find(
      (item) => item.Name === 'Radiohead',
    )
    expect(radiohead?.ProviderIds).toMatchObject({ MusicBrainzArtist: artist })

    const stream = await play(client, inception?.Id as string)
    expect(stream.status).toBe(302)
    expect(decodeURIComponent(new URL(stream.headers.get('Location') ?? '').pathname)).toBe(
      '/media/library/Movies/Inception (2010)/Inception (2010).mkv',
    )

    const member = await signIn(`viewer-${crypto.randomUUID().slice(0, 8)}`, 'user')
    const films = (await (await apiFetch('/api/library-titles?kind=movie', { cookie: member.cookie })).json()) as {
      items: Array<{ mediaKey: string; media: { title: string } | null }>
    }
    expect(films.items).toContainEqual(
      expect.objectContaining({ mediaKey: 'tmdb:movie:27205', media: expect.objectContaining({ title: 'Inception' }) }),
    )
    const albums = (await (await apiFetch('/api/library-albums', { cookie: member.cookie })).json()) as {
      items: Array<{ mediaKey: string; title: string }>
    }
    expect(albums.items).toContainEqual(
      expect.objectContaining({ mediaKey: `airmeta:album:${mb(releaseGroup)}`, title: 'OK Computer' }),
    )
    const books = (await (await apiFetch('/api/library-books', { cookie: member.cookie })).json()) as {
      items: Array<{ mediaKey: string; title: string }>
    }
    expect(books.items).toContainEqual(
      expect.objectContaining({ mediaKey: 'airmeta:book:ol-OL893415W', title: 'Dune' }),
    )
    const held = (await (
      await apiFetch('/api/availability?mediaKeys=tmdb:movie:27205', { cookie: member.cookie })
    ).json()) as { items: Array<{ state: string; versions: Array<{ links: { stream: string } }> }> }
    expect(held.items[0]?.state).toBe('available')
    const web = await apiFetch(new URL(held.items[0]?.versions[0]?.links.stream ?? '').pathname, {
      cookie: member.cookie,
      redirect: 'manual',
    })
    expect(web.status).toBe(302)
    expect(decodeURIComponent(new URL(web.headers.get('Location') ?? '').pathname)).toBe(
      '/media/library/Movies/Inception (2010)/Inception (2010).mkv',
    )
  })

  it('files only the selected audiobook from an author folder [spec: library/match-unidentified]', async () => {
    const novel = bookWork({
      title: '1984',
      authors: [{ airmetaId: null, id: null, name: 'George Orwell' }],
      firstPublishYear: 1949,
    })
    stubUpstreams(
      {
        'vault/Spoken/George Orwell/1984.m4b': 7_000,
        'vault/Spoken/George Orwell/Animal Farm.m4b': 3_000,
      },
      (url) => {
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [] })
        if (url.pathname === '/api/book/works') {
          return Response.json({ items: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } })
        }
        if (url.pathname === '/api/book/works/ol-OL1W') return Response.json(novel)
        return null
      },
    )
    const instance = await configureInstance({ prefix: 'vault', directories: { audiobook: 'Spoken' } })
    const { scanStorage, unidentified } = storageScans(instance)
    expect(await scanStorage()).toMatchObject({ status: 'completed', unidentifiedCount: 2, failedCount: 0 })
    const files = await unidentified()
    const selected = files.find((file) => file.name === '1984.m4b')!
    const { cookie } = instance.admin
    const mediaKey = 'airmeta:book:ol-OL1W'
    const matched = await apiFetch(`/api/storage-scan-files/${selected.id}/match`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ kind: 'book', mediaKey }),
    })
    expect(matched.status).toBe(200)
    const details = await apiFetch(`/api/library-books/${encodeURIComponent(mediaKey)}`, { cookie })
    expect.soft(await details.json()).toMatchObject({ files: [{ format: 'audiobook', fileName: '1984.m4b' }] })
    expect(await unidentified()).toMatchObject([
      { name: 'Animal Farm.m4b', guess: { title: 'Animal Farm', creator: 'George Orwell' } },
    ])
  })

  it('retires only missing pending paths after a successful listing', async () => {
    const kept = 'library/Movies/Mystery Kept.mkv'
    const gone = 'library/Movies/Mystery Gone.mkv'
    stubUpstreams({ [kept]: 10, [gone]: 20 })
    const instance = await configureInstance()
    const { scanStorage, unidentified } = storageScans(instance)
    expect(await scanStorage()).toMatchObject({ status: 'completed', unidentifiedCount: 2 })
    const original = await unidentified()
    stubUpstreams({}, (url) => (url.origin === MOCK_S3_ORIGIN ? new Response('offline', { status: 403 }) : null))
    expect(await scanStorage()).toMatchObject({ status: 'failed' })
    expect(await unidentified()).toEqual(original)

    stubUpstreams({ [kept]: 10 })
    expect(await scanStorage()).toMatchObject({ status: 'completed', unidentifiedCount: 1 })
    expect(await unidentified()).toMatchObject([{ id: original.find((file) => file.path === kept)!.id, path: kept }])
    stubUpstreams({})
    expect(await scanStorage()).toMatchObject({ status: 'completed', unidentifiedCount: 0 })
    expect(await unidentified()).toEqual([])
  })

  it('protects a manual match for the same object version and reopens a same-size replacement', async () => {
    const path = 'library/Movies/Mystery Home Video.mkv'
    let revision = 'one'
    stubUpstreams({}, (url) => {
      if (url.origin !== MOCK_S3_ORIGIN || !url.searchParams.has('list-type')) return null
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>
        <Contents><Key>${path}</Key><Size>100</Size><ETag>"${revision}"</ETag></Contents></ListBucketResult>`)
    })
    const instance = await configureInstance()
    const { scanStorage, unidentified } = storageScans(instance)
    expect(await scanStorage()).toMatchObject({ status: 'completed', unidentifiedCount: 1 })
    const [pending] = await unidentified()
    const matched = await apiFetch(`/api/storage-scan-files/${pending!.id}/match`, {
      method: 'PUT',
      cookie: instance.admin.cookie,
      body: JSON.stringify({ kind: 'movie', tmdbId: 550 }),
    })
    expect(matched.status).toBe(200)
    expect(await scanStorage()).toMatchObject({ status: 'completed', skippedCount: 1, unidentifiedCount: 0 })
    expect(await unidentified()).toEqual([])
    revision = 'two'
    expect(await scanStorage()).toMatchObject({ status: 'completed', skippedCount: 0, unidentifiedCount: 1 })
    expect(await unidentified()).toMatchObject([{ path, reason: 'no_match' }])
  })

  it('offers only confirmed misses for manual matching as the catalog recovers [spec: library/match-unidentified]', async () => {
    let offline = true
    stubUpstreams(
      {
        'library/Movies/Inception (2010).mkv': 4000,
        'library/Movies/Mystery Later.mkv': 3000,
        'library/Movies/Mystery Now.mkv': 2000,
      },
      (url) => {
        if (
          offline &&
          url.hostname === 'api.themoviedb.org' &&
          url.pathname.includes('/search/') &&
          url.searchParams.get('query') !== 'Mystery Now'
        )
          return new Response('offline', { status: 502 })
        return null
      },
    )
    const instance = await configureInstance()
    const { cookie } = instance.admin
    const { scanStorage, unidentified } = storageScans(instance)
    const scan = await scanStorage()
    const queue = async () =>
      (await apiFetch(`/api/storage-scan-files?storageId=${instance.storage.id}&pageSize=1`, { cookie })).json()
    const repair = async () => {
      const response = await app.fetch(
        new Request('https://app.test/api/background-tasks/repair-library-index/runs', {
          method: 'POST',
          headers: { cookie },
        }),
        { ...testEnv, JOBS: { send: async () => undefined } },
      )
      expect(response.status).toBe(201)
      const { id } = (await response.json()) as { id: string }
      const deps = createDeps(testEnv)
      await runJob(deps, id, jobHandlers(testEnv, deps))
      expect((await deps.jobsRepo.get(id))?.status).toBe('succeeded')
    }
    const waiting = {
      items: [{ name: 'Mystery Now.mkv', reason: 'no_match', error: null }],
      pagination: { totalItems: 1, totalPages: 1 },
      countsByStorage: { [instance.storage.id]: 1 },
    }
    expect(scan).toMatchObject({
      status: 'completed',
      unidentifiedCount: 1,
      failedCount: 2,
      lastError: expect.stringContaining('502'),
    })
    expect(await queue()).toMatchObject(waiting)
    await repair()
    expect(await queue()).toMatchObject(waiting)
    offline = false
    await repair()
    expect(await queue()).toMatchObject({
      pagination: { totalItems: 2, totalPages: 2 },
      countsByStorage: { [instance.storage.id]: 2 },
    })
    expect(await unidentified()).toContainEqual(
      expect.objectContaining({ name: 'Mystery Later.mkv', reason: 'no_match', error: null }),
    )
    expect(await (await apiFetch('/api/library-titles?kind=movie', { cookie })).json()).toMatchObject({
      items: [{ id: 27205 }],
    })
  })

  it('keeps the files a scan could not identify until they are matched or skipped [spec: library/match-unidentified]', async () => {
    stubUpstreams({
      'library/Movies/Mystery Home Video.mkv': 7_000,
      'library/Movies/Mystery Other.mkv': 3_000,
      'library/Movies/Inception (2010)/Inception (2010).mkv': 4_000,
    })
    const instance = await configureInstance()
    const { scanStorage, unidentified } = storageScans(instance)

    expect(await scanStorage()).toMatchObject({ status: 'completed', addedCount: 1, unidentifiedCount: 2 })
    const listed = await unidentified()
    expect(listed).toHaveLength(2)
    const [home, other] = [...listed].sort((a, b) => a.name.localeCompare(b.name))
    expect(home).toMatchObject({
      path: 'library/Movies/Mystery Home Video.mkv',
      name: 'Mystery Home Video.mkv',
      sizeBytes: 7_000,
      collectionType: 'movies',
      status: 'unidentified',
      reason: 'no_match',
      guess: { title: 'Mystery Home Video', year: null },
      guessed: false,
      media: null,
    })
    expect(other).toMatchObject({ name: 'Mystery Other.mkv' })
    const second = await apiFetch(`/api/storage-scan-files?storageId=${instance.storage.id}&page=2&pageSize=1`, {
      cookie: instance.admin.cookie,
    })
    expect(await second.json()).toMatchObject({
      items: [{ id: listed[1].id }],
      pagination: { page: 2, pageSize: 1, totalItems: 2, totalPages: 2 },
      countsByStorage: { [instance.storage.id]: 2 },
    })
    expect(second.headers.get('Link')).toContain('rel="first"')

    const usage = (await (
      await apiFetch('/api/storage-usage', { cookie: instance.admin.cookie })
    ).json()) as StorageUsageReport
    expect(usage.storages.find((entry) => entry.storageId === instance.storage.id)).toEqual({
      storageId: instance.storage.id,
      totalBytes: null,
      usedBytes: null,
      byKind: { movie: 4_000, series: 0, music: 0, book: 0, unidentified: 10_000 },
    })

    const candidates = (await (
      await apiFetch(`/api/storage-scan-files/${home.id}/candidates`, { cookie: instance.admin.cookie })
    ).json()) as { items: StorageScanFileCandidate[] }
    expect(candidates.items).toEqual([
      expect.objectContaining({
        media: expect.objectContaining({ id: 550, kind: 'movie', title: 'Fight Club' }),
        reason: 'search',
      }),
    ])

    const matched = await apiFetch(`/api/storage-scan-files/${home.id}/match`, {
      method: 'PUT',
      cookie: instance.admin.cookie,
      body: JSON.stringify({ kind: 'movie', tmdbId: 550 }),
    })
    expect(matched.status).toBe(200)
    expect(await matched.json()).toMatchObject({ status: 'matched', match: { kind: 'movie', tmdbId: 550 } })
    const skipped = await apiFetch(`/api/storage-scan-files/${other.id}/skip`, {
      method: 'PUT',
      cookie: instance.admin.cookie,
    })
    expect(skipped.status).toBe(200)
    const again = await apiFetch(`/api/storage-scan-files/${other.id}/skip`, {
      method: 'PUT',
      cookie: instance.admin.cookie,
    })
    expect(again.status).toBe(409)

    const titles = (await (
      await apiFetch('/api/library-titles?kind=movie', { cookie: instance.admin.cookie })
    ).json()) as {
      items: Array<{ id: number }>
    }
    expect(titles.items.map((title) => title.id)).toContain(550)
    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('matcher')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const movies = await listItems(client, userId as string, 'Movie')
    expect(movies.find((item) => item.ProviderIds.Tmdb === '550')).toMatchObject({ Name: 'Fight Club' })
    expect(movies.some((item) => item.Name === 'Mystery Home Video')).toBe(false)

    expect(await scanStorage()).toMatchObject({ status: 'completed', unidentifiedCount: 0 })
    expect(await unidentified()).toEqual([])
    const after = (await (
      await apiFetch('/api/storage-usage', { cookie: instance.admin.cookie })
    ).json()) as StorageUsageReport
    expect(after.storages.find((entry) => entry.storageId === instance.storage.id)?.byKind).toEqual({
      movie: 11_000,
      series: 0,
      music: 0,
      book: 0,
      unidentified: 3_000,
    })
    expect(after.library).toMatchObject({ movies: 2 })

    const member = await signIn(`member-${crypto.randomUUID().slice(0, 8)}`, 'user')
    expect((await apiFetch('/api/storage-scan-files', { cookie: member.cookie })).status).toBe(403)
    expect((await apiFetch('/api/storage-usage', { cookie: member.cookie })).status).toBe(403)
  })

  it('scans OneDrive from a scoped delta link and rebuilds after expiry [spec: library/scan-changes]', async () => {
    const origin = 'https://graph.scan.test'
    const graph = `${origin}/v1.0/me/drive`
    const link = (token: string) => `${graph}/root/delta?token=${token}`
    let lists = 0
    let version = '1'
    let expired = false
    const tokens: string[] = []
    const movie = () => ({
      id: 'file',
      name: 'Inception (2010).mkv',
      size: 4000,
      file: {},
      eTag: version,
      parentReference: { driveId: 'drive', id: 'movies' },
    })
    const original = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === 'api.themoviedb.org') return tmdb(url)
      if (url.origin !== origin) return original(input, init)
      if (url.pathname === '/token') return Response.json({ access_token: 'access' })
      if (url.pathname.endsWith('/me/drive')) return Response.json({ id: 'drive' })
      if (url.pathname.endsWith('/root:/media'))
        return Response.json({ id: 'base', folder: {}, parentReference: { driveId: 'drive' } })
      if (url.pathname.endsWith('/root/delta')) {
        const token = url.searchParams.get('token')!
        tokens.push(token)
        if (token === 'latest') return Response.json({ value: [], '@odata.deltaLink': link('first-private') })
        if (expired) return new Response(null, { status: 410 })
        return Response.json({
          value: version === '1' ? [] : [movie(), { ...movie(), id: 'else', parentReference: { id: 'outside' } }],
          '@odata.deltaLink': link(`private-${version}`),
        })
      }
      if (url.pathname.endsWith('/children')) {
        lists++
        return Response.json({
          value: url.pathname.endsWith('/media:/children') ? [{ id: 'movies', name: 'Movies', folder: {} }] : [movie()],
        })
      }
      return new Response(null, { status: 404 })
    })
    const { admin } = await configureInstance()
    const response = await apiFetch('/api/storages', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({
        name: 'Drive',
        kind: 'onedrive',
        endpoint: origin,
        bucket: 'me/drive',
        prefix: 'media',
        credentials: { clientId: 'client', refreshToken: 'refresh', tokenEndpoint: `${origin}/token` },
      }),
    })
    expect(response.status).toBe(201)
    const { scanStorage } = storageScans({ admin, storage: (await response.json()) as { id: string } })
    expect(await scanStorage()).toMatchObject({
      lastError: null,
      status: 'completed',
      strategy: 'listing',
      addedCount: 1,
    })
    const second = await scanStorage()
    expect(second).toMatchObject({ strategy: 'changes', skippedCount: 1, processedCount: 1 })
    expect(JSON.stringify(second)).not.toContain('private')
    version = '2'
    expect(await scanStorage()).toMatchObject({ strategy: 'changes', updatedCount: 1, processedCount: 1 })
    expect(lists).toBe(2)
    expired = true
    expect(await scanStorage()).toMatchObject({ status: 'completed', strategy: 'listing', skippedCount: 1 })
    expect(lists).toBe(4)
    expect(tokens).toEqual(['latest', 'first-private', 'private-1', 'private-2', 'latest'])
  })

  it('plays a Google Drive file through the Worker, answering a range request with 206', async () => {
    let version = '1'
    let listings = 0
    let changes = 0
    const DRIVE = 'https://drive.jellyfin.test'
    const FOLDER = 'application/vnd.google-apps.folder'
    const driveRequests: Array<{ url: URL; authorization: string | null; range: string | null }> = []
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === 'api.themoviedb.org') return tmdb(url)
      if (url.origin !== DRIVE) return originalFetch(input, init)
      if (url.pathname === '/token') return Response.json({ access_token: 'drive-access-token' })
      if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: 'account' } })
      if (url.pathname === '/drive/v3/files/folder-movies')
        return Response.json({ id: 'folder-movies', mimeType: FOLDER, trashed: false })
      if (url.pathname === '/drive/v3/changes/startPageToken') return Response.json({ startPageToken: 'private-start' })
      if (url.pathname === '/drive/v3/changes') {
        changes++
        return Response.json({
          newStartPageToken: 'private-next',
          changes:
            version === '1'
              ? []
              : [
                  {
                    changeType: 'file',
                    removed: false,
                    fileId: 'file-inception',
                    file: {
                      id: 'file-inception',
                      version,
                      name: 'Inception (2010).mkv',
                      mimeType: 'video/x-matroska',
                      size: '4000',
                      trashed: false,
                      parents: ['folder-movies'],
                    },
                  },
                ],
        })
      }
      if (url.pathname === '/drive/v3/files/file-inception') {
        driveRequests.push({
          url,
          authorization: request.headers.get('Authorization'),
          range: request.headers.get('Range'),
        })
        return new Response('abcd', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-3/4000', 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes' },
        })
      }
      const q = url.searchParams.get('q') ?? ''
      if (q.startsWith("name = 'Movies'"))
        return Response.json({ files: [{ id: 'folder-movies', name: 'Movies', mimeType: FOLDER }] })
      if (q === "'folder-movies' in parents and trashed = false" || q.startsWith("name = 'Inception (2010).mkv'")) {
        if (q.startsWith("'folder-movies'")) listings++
        return Response.json({
          files: [
            { id: 'file-inception', version, name: 'Inception (2010).mkv', mimeType: 'video/x-matroska', size: '4000' },
          ],
        })
      }
      return Response.json({ files: [] })
    })
    const instance = await configureInstance()
    const storageRes = await apiFetch('/api/storages', {
      method: 'POST',
      cookie: instance.admin.cookie,
      body: JSON.stringify({
        name: 'Drive',
        kind: 'google_drive',
        endpoint: DRIVE,
        bucket: 'folder-root',
        prefix: 'Movies',
        isDefault: false,
        credentials: {
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: 'refresh',
          tokenEndpoint: `${DRIVE}/token`,
        },
      }),
    })
    expect(storageRes.status).toBe(201)
    const drive = (await storageRes.json()) as { id: string }
    const created = await apiFetch('/api/storage-scans', {
      method: 'POST',
      cookie: instance.admin.cookie,
      body: JSON.stringify({ storageId: drive.id }),
    })
    const scan = (await created.json()) as StorageScan
    expect(created.headers.get('Location')).toBe(`https://app.test/api/storage-scans/${scan.id}`)
    const readScan = await apiFetch(`/api/storage-scans/${scan.id}`, { cookie: instance.admin.cookie })
    expect(readScan.status).toBe(200)
    expect(await readScan.json()).toMatchObject({ id: scan.id })
    await runStorageScan(scan.id)
    const start = async (mode: StorageScan['mode'] = 'incremental') => {
      const response = await app.fetch(
        new Request('https://app.test/api/storage-scans', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: instance.admin.cookie },
          body: JSON.stringify({ storageId: drive.id, mode }),
        }),
        { ...testEnv, JOBS: { send: async () => undefined } },
      )
      expect(response.status).toBe(201)
      return ((await response.json()) as StorageScan).id
    }
    const finish = async (id: string) => {
      await runStorageScan(id)
      return (
        await apiFetch(`/api/storage-scans/${id}`, { cookie: instance.admin.cookie })
      ).json() as Promise<StorageScan>
    }
    const second = await start()
    expect(await start()).toBe(second)
    expect(await finish(second)).toMatchObject({
      strategy: 'changes',
      status: 'completed',
      processedCount: 1,
      skippedCount: 1,
      updatedCount: 0,
    })
    expect(await finish(await start('full'))).toMatchObject({
      mode: 'full',
      strategy: 'listing',
      updatedCount: 1,
      skippedCount: 0,
    })
    version = '2'
    expect(await finish(await start())).toMatchObject({ updatedCount: 1, skippedCount: 0 })
    expect({ changes, listings }).toEqual({ changes: 2, listings: 2 })
    expect(
      JSON.stringify(await (await apiFetch('/api/storage-scans', { cookie: instance.admin.cookie })).json()),
    ).not.toContain('private-')
    const cancelled = await start()
    const cancel = (id: string) =>
      apiFetch(`/api/storage-scans/${id}`, { cookie: instance.admin.cookie, method: 'DELETE' })
    expect((await cancel(second)).status).toBe(409)
    expect((await cancel(crypto.randomUUID())).status).toBe(404)
    expect((await cancel(cancelled)).status).toBe(204)
    expect(await finish(cancelled)).toMatchObject({ status: 'cancelled', processedCount: 0, removedCount: 0 })

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('drive-tv')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const inception = (await listItems(client, userId as string, 'Movie')).find(
      (item) => item.ProviderIds.Tmdb === '27205',
    )
    const info = await client.request(`/Items/${inception?.Id}/PlaybackInfo`, { method: 'POST', body: '{}' })
    const { MediaSources } = (await info.json()) as { MediaSources: Array<{ DirectStreamUrl: string }> }
    const stream = await client.request(MediaSources[0].DirectStreamUrl, { headers: { Range: 'bytes=0-3' } })

    expect(stream.status).toBe(206)
    expect(stream.headers.get('Content-Range')).toBe('bytes 0-3/4000')
    expect(await stream.text()).toBe('abcd')
    expect(driveRequests).toEqual([
      expect.objectContaining({ authorization: 'Bearer drive-access-token', range: 'bytes=0-3' }),
    ])
    expect(driveRequests[0].url.searchParams.get('alt')).toBe('media')
  })

  it('takes a film out of the libraries when its only file is removed, leaving it saved [spec: library/file-removed]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const member = await signIn(`saver-${crypto.randomUUID().slice(0, 8)}`, 'user')
    const tmdbId = 880_000 + Math.floor(Math.random() * 10_000)
    const mediaKey = `tmdb:movie:${tmdbId}`
    const file = await fileVideo({
      storageId: instance.storage.id,
      tmdbId,
      mediaType: 'movie',
      fileName: 'Removed Film (2001).mkv',
      card: { title: 'Removed Film' },
    })
    const library = testLibrary()
    const itemId = await library.libraryCatalog.find(movieKey(tmdbId))
    await testShelf().memberStateRepo.setFavorite(member.userId, itemId as string, Date.now(), Date.now())
    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient(`remover-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const films = async () =>
      (
        (await (await apiFetch('/api/library-titles?kind=movie', { cookie: member.cookie })).json()) as {
          items: Array<{ mediaKey: string }>
        }
      ).items.map((item) => item.mediaKey)
    const inClients = async () =>
      (await listItems(client, userId as string, 'Movie')).some((item) => item.ProviderIds.Tmdb === String(tmdbId))
    const saved = async (onlyInLibrary: boolean) =>
      (
        (await (
          await apiFetch(`/api/library-items?status=saved&onlyInLibrary=${onlyInLibrary}`, { cookie: member.cookie })
        ).json()) as { items: Array<{ mediaKey: string }> }
      ).items.map((item) => item.mediaKey)
    expect(await films()).toContain(mediaKey)
    expect(await inClients()).toBe(true)
    expect(await saved(true)).toContain(mediaKey)

    expect((await apiFetch(`/api/media-files/${file.id}`, { method: 'DELETE', cookie: member.cookie })).status).toBe(
      403,
    )
    const removed = await apiFetch(`/api/media-files/${file.id}`, { method: 'DELETE', cookie: instance.admin.cookie })
    expect(removed.status).toBe(204)
    expect(
      (await apiFetch(`/api/media-files/${file.id}`, { method: 'DELETE', cookie: instance.admin.cookie })).status,
    ).toBe(404)

    expect(await films()).not.toContain(mediaKey)
    expect(await inClients()).toBe(false)
    expect(await saved(false)).toContain(mediaKey)
    expect(await saved(true)).not.toContain(mediaKey)
  })

  it('lists music and books in their own libraries, an album under its artist [spec: jellyfin/music-and-books]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const storageId = instance.storage.id
    const releaseGroup = mb(crypto.randomUUID())
    const artist = { key: artistKey(mb(crypto.randomUUID())), card: { title: 'Portishead' } }
    const album = { key: albumKey(releaseGroup), card: { title: 'Dummy', year: 1994 } }
    for (const [position, title] of [
      [2, 'Wandering Star'],
      [1, 'Mysterons'],
    ] as const) {
      await fileObject(
        {
          collection: 'music',
          items: [
            artist,
            album,
            {
              key: albumTrackKey(releaseGroup, 1, position),
              indexNumber: position,
              parentIndexNumber: 1,
              card: { title },
            },
          ],
        },
        { storageId, objectKey: `Music/Portishead/Dummy (1994)/0${position} ${title}.flac` },
      )
    }
    const work = `airmeta:book:ol-OL${Math.floor(Math.random() * 1_000_000)}W`
    for (const [format, objectKey] of [
      ['ebook', 'Ebooks/Ursula K. Le Guin/The Dispossessed (1974)/The Dispossessed.epub'],
      ['audiobook', 'Audiobooks/Ursula K. Le Guin/The Dispossessed (1974)/01 Chapter One.mp3'],
    ] as const) {
      const key = bookKey(work, format) as CatalogKey
      await fileObject(
        { collection: 'books', items: [{ key, card: { title: 'The Dispossessed', year: 1974 } }] },
        { storageId, objectKey },
      )
    }

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient(`reader-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const read = async <T>(path: string) => {
      const res = await client.request(path)
      expect(res.status).toBe(200)
      return (await res.json()) as T
    }
    type Item = JellyfinItem & { CollectionType?: string; IndexNumber?: number; AlbumArtist?: string }
    const views = (await read<{ Items: Item[] }>(`/Users/${userId}/Views`)).Items
    const music = views.find((view) => view.CollectionType === 'music')
    const books = views.find((view) => view.CollectionType === 'books')
    expect(music).toBeDefined()
    expect(books).toBeDefined()

    const artists = (
      await read<{ Items: Item[] }>(
        `/Users/${userId}/Items?ParentId=${music?.Id}&IncludeItemTypes=MusicArtist&Recursive=true`,
      )
    ).Items
    const portishead = artists.find((item) => item.Name === 'Portishead')
    expect(portishead).toBeDefined()
    const albums = (await read<{ Items: Item[] }>(`/Users/${userId}/Items?ParentId=${portishead?.Id}`)).Items
    const dummy = albums.find((item) => item.Name === 'Dummy')
    expect(dummy).toMatchObject({ Type: 'MusicAlbum' })
    const tracks = (await read<{ Items: Item[] }>(`/Users/${userId}/Items?ParentId=${dummy?.Id}&SortBy=IndexNumber`))
      .Items
    expect(tracks.map((track) => [track.IndexNumber, track.Name])).toEqual([
      [1, 'Mysterons'],
      [2, 'Wandering Star'],
    ])
    for (const [index, track] of tracks.entries()) {
      const info = await client.request(`/Items/${track.Id}/PlaybackInfo`, { method: 'POST', body: '{}' })
      const { MediaSources } = (await info.json()) as { MediaSources: Array<{ DirectStreamUrl: string }> }
      const stream = await client.request(MediaSources[0].DirectStreamUrl)
      expect(stream.status).toBe(302)
      expect(decodeURIComponent(new URL(stream.headers.get('Location') ?? '').pathname)).toContain(
        `0${index + 1} ${track.Name}.flac`,
      )
    }

    const shelf = (await read<{ Items: Item[] }>(`/Users/${userId}/Items?ParentId=${books?.Id}&Recursive=true`)).Items
    expect(
      shelf
        .filter((item) => item.Name === 'The Dispossessed')
        .map((item) => item.Type)
        .sort(),
    ).toEqual(['AudioBook', 'Book'])
  })

  it('refreshes held artwork independently of tracks and changes Jellyfin tags with content [spec: music/library/stable-artwork]', async () => {
    const artist = '01a27d59-72ae-7226-8b1b-812ab484311d'
    const album = '01a27d59-7375-71df-b87e-44511c2ac5d0'
    const old = 'https://covers.example/old.jpg'
    const first = 'a'.repeat(32)
    const second = 'b'.repeat(32)
    const albumPath = `/api/music/albums/${album}/cover`
    const artistPath = `/api/music/artists/${artist}/portrait`
    const probes: Array<[string, string | null]> = []
    let version = first
    let unavailable = true
    stubUpstreams({}, (url, request) => {
      if (url.pathname !== albumPath && url.pathname !== artistPath) return null
      expect(request.method).toBe('HEAD')
      const validator = request.headers.get('If-None-Match')
      probes.push([url.pathname, validator])
      if (unavailable) return new Response(null, { status: url.pathname === albumPath ? 502 : 404 })
      const etag = `"${version}"`
      return new Response(null, {
        status: validator === etag ? 304 : 200,
        headers: { ETag: etag, 'Content-Type': 'image/jpeg' },
      })
    })
    const instance = await configureInstance()
    await fileObject(
      {
        collection: 'music',
        items: [
          { key: artistKey(artist), card: { title: 'Artist' } },
          { key: albumKey(album), card: { title: 'Album', details: { posterPath: old } } },
          { key: albumTrackKey(album, 1, 1), card: { title: 'Song' }, parentIndexNumber: 1, indexNumber: 1 },
        ],
      },
      { storageId: instance.storage.id, objectKey: 'Music/Artist/Album/Song.flac' },
    )
    const deps = createDeps(testEnv)
    const client = jellyfinClient('stable-music-art')
    const password = await createAppPassword(instance.admin.cookie)
    const { userId } = await client.signIn(instance.admin.name, password.password)
    const read = async () => deps.musicLibraryRepo.findAlbum(airMetaKey('album', album))
    const tracks = (await read())?.tracks
    const start = Date.now()
    const day = 86_400_000
    await backfillMusicArtwork(deps, start)
    expect((await read())?.coverUrl).toBe(old)
    expect(probes).toHaveLength(2)
    unavailable = false
    await backfillMusicArtwork(deps, start + 1000)
    expect(probes).toHaveLength(2)
    await backfillMusicArtwork(deps, start + day)
    const address = (path: string) => `https://airmeta.app.test${path}?v=${version}`
    const check = async () => {
      expect(await read()).toMatchObject({ coverUrl: address(albumPath), artistImageUrl: address(artistPath), tracks })
      for (const [type, path] of [
        ['MusicAlbum', albumPath],
        ['MusicArtist', artistPath],
      ]) {
        const [item] = await listItems(client, userId as string, type)
        expect(item).toMatchObject({ ImageTags: { Primary: address(path).split('/').at(-1) } })
        const image = await client.request(`/Items/${item.Id}/Images/Primary`)
        expect(image.status).toBe(302)
        expect(image.headers.get('Location')).toBe(address(path))
      }
    }
    await check()
    for (const key of [artistKey(artist), albumKey(album)])
      await deps.libraryCatalog.refreshCard(key, { details: { posterPath: old } })
    await backfillMusicArtwork(deps, start + 8 * day)
    expect(probes.slice(-2).map(([, tag]) => tag)).toEqual([`"${first}"`, `"${first}"`])
    await check()
    version = second
    await backfillMusicArtwork(deps, start + 15 * day)
    await check()
    unavailable = true
    await backfillMusicArtwork(deps, start + 22 * day)
    await check()
  })

  it('sends a client to the artwork size its width asks for [spec: jellyfin/artwork-width]', async () => {
    const album = '01a27d59-7375-71df-b87e-44511c2ac5d0'
    const cover = `https://airmeta.app.test/api/music/albums/${album}/cover?v=${'c'.repeat(32)}`
    const instance = await configureInstance()
    await fileObject(
      {
        collection: 'music',
        items: [
          { key: albumKey(album), card: { title: 'Album', details: { posterPath: cover } } },
          { key: albumTrackKey(album, 1, 1), card: { title: 'Song' }, parentIndexNumber: 1, indexNumber: 1 },
        ],
      },
      { storageId: instance.storage.id, objectKey: 'Music/Album/Song.flac' },
    )
    const client = jellyfinClient('sized-artwork')
    const password = await createAppPassword(instance.admin.cookie)
    const { userId } = await client.signIn(instance.admin.name, password.password)
    const [item] = await listItems(client, userId as string, 'MusicAlbum')
    const image = (query: string) => client.request(`/Items/${item!.Id}/Images/Primary${query}`)
    const small = await image('?maxWidth=300')
    expect(small.status).toBe(302)
    expect(small.headers.get('Location')).toBe(`${cover}&size=400`)
    const large = await image('?maxWidth=1000')
    expect(large.headers.get('Location')).toBe(`${cover}&size=1200`)
    const unnamed = await image('')
    expect(unnamed.status).toBe(302)
    expect(unnamed.headers.get('Location')).toBe(cover)
  })

  it('serves AirMeta portraits for existing artists after metadata refresh [spec: jellyfin/artist-portraits]', async () => {
    const portrait = 'https://cdn.test/portishead.jpg'
    const artists = [
      { id: mb(crypto.randomUUID()), name: 'Portishead', photo: portrait },
      { id: mb(crypto.randomUUID()), name: 'Unknown band', photo: null },
    ]
    stubUpstreams({}, (url) => {
      const artist = artists.find(({ id }) => url.pathname === `/api/music/artists/${id}`)
      return artist ? Response.json(artistAnswer(artist.id, artist.name, { imageUrl: artist.photo })) : null
    })
    const instance = await configureInstance()
    for (const artist of artists) {
      const releaseGroup = mb(crypto.randomUUID())
      await fileObject(
        {
          collection: 'music',
          items: [
            { key: artistKey(artist.id), card: { title: artist.name } },
            { key: albumKey(releaseGroup), card: { title: 'Album' }, fresh: true },
            { key: albumTrackKey(releaseGroup, 1, 1), card: { title: 'Song' } },
          ],
        },
        { storageId: instance.storage.id, objectKey: `Music/${artist.name}/Album/Song.flac` },
      )
    }
    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('artist-portraits')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const listArtists = async (endpoint: string) => {
      const res = await client.request(`${endpoint}?UserId=${userId}`)
      expect(res.status).toBe(200)
      return ((await res.json()) as { Items: Array<JellyfinItem & { ImageTags: Record<string, string> }> }).Items
    }
    const [portishead, missing] = await listArtists('/Artists')
    expect(portishead.ImageTags).toEqual({})

    await expect(refreshLibraryMetadata(createDeps(testEnv), CREDENTIALS_SECRET)).resolves.toEqual({
      refreshed: 2,
      failed: 0,
    })

    for (const endpoint of ['/Artists', '/Artists/AlbumArtists']) {
      expect(
        (await listArtists(endpoint)).map(({ Id, Name, Type, ImageTags }) => ({ Id, Name, Type, ImageTags })),
      ).toEqual([
        { Id: portishead.Id, Name: 'Portishead', Type: 'MusicArtist', ImageTags: { Primary: 'portishead' } },
        { Id: missing.Id, Name: 'Unknown band', Type: 'MusicArtist', ImageTags: {} },
      ])
    }
    const image = await client.request(`/Items/${portishead.Id}/Images/Primary`)
    expect(image.status).toBe(302)
    expect(image.headers.get('Location')).toBe(portrait)
    expect((await client.request(`/Items/${missing.Id}/Images/Primary`)).status).toBe(404)
  })

  it('reads as a Jellyfin server to a client that checks the address first [spec: jellyfin/client-accepts-the-address]', async () => {
    stubUpstreams()
    const publicInfo = await jellyfinClient('address-probe').request('/System/Info/Public')
    expect(publicInfo.status).toBe(200)
    expect(await publicInfo.json()).toMatchObject({
      ProductName: 'Jellyfin Server',
      ServerName: 'Airtrove',
    })
  })

  it('tells a client which playlists hold music [spec: playlists/announced-by-media]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const storageId = instance.storage.id
    await fileVideo({
      storageId,
      tmdbId: 550,
      mediaType: 'movie',
      fileName: 'Fight Club.mkv',
      card: { title: 'Fight Club' },
    })
    const releaseGroup = mb(crypto.randomUUID())
    await fileObject(
      {
        collection: 'music',
        items: [
          { key: artistKey(mb(crypto.randomUUID())), card: { title: 'Radiohead' } },
          { key: albumKey(releaseGroup), card: { title: 'OK Computer', year: 1997 } },
          {
            key: albumTrackKey(releaseGroup, 1, 1),
            indexNumber: 1,
            parentIndexNumber: 1,
            card: { title: 'Airbag' },
          },
        ],
      },
      { storageId, objectKey: 'Music/Radiohead/OK Computer (1997)/01 Airbag.flac' },
    )

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient(`playlists-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const read = async <T>(path: string) => {
      const res = await client.request(path)
      expect(res.status).toBe(200)
      return (await res.json()) as T
    }
    type Item = JellyfinItem & { CollectionType?: string; MediaType?: string }

    const views = (await read<{ Items: Item[] }>(`/Users/${userId}/Views`)).Items
    const music = views.find((view) => view.CollectionType === 'music')
    const [track] = (
      await read<{ Items: Item[] }>(
        `/Users/${userId}/Items?ParentId=${music?.Id}&IncludeItemTypes=Audio&Recursive=true`,
      )
    ).Items
    const [film] = (await read<{ Items: Item[] }>(`/Users/${userId}/Items?IncludeItemTypes=Movie&Recursive=true`)).Items

    const playlist = async (name: string, itemId: string) => {
      const created = await client.request(`/Playlists?Name=${encodeURIComponent(name)}&Ids=${itemId}`, {
        method: 'POST',
        body: '{}',
      })
      expect(created.status).toBe(200)
      return ((await created.json()) as { Id: string }).Id
    }
    const songs = await playlist('Songs', track?.Id as string)
    const films = await playlist('Films', film?.Id as string)
    const empty = await client.request(`/Playlists?Name=Empty&MediaType=Audio&UserId=${userId}`, {
      method: 'POST',
      body: '{}',
    })
    expect(empty.status).toBe(200)
    const emptyId = ((await empty.json()) as { Id: string }).Id

    const listed = (await read<{ Items: Item[] }>(`/Users/${userId}/Items?IncludeItemTypes=Playlist&Recursive=true`))
      .Items
    expect(
      Object.fromEntries(
        listed.filter((item) => [songs, films, emptyId].includes(item.Id)).map((item) => [item.Name, item.MediaType]),
      ),
    ).toEqual({ Songs: 'Audio', Films: 'Video', Empty: 'Audio' })
  })

  it('groups music genres with dedicated art and opens each to albums and songs [spec: jellyfin/music-genres]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const releaseGroup = crypto.randomUUID()
    const cover = `https://coverartarchive.org/release-group/${releaseGroup}/front-500.jpg`
    await fileObject(
      {
        collection: 'music',
        items: [
          { key: artistKey(mb(crypto.randomUUID())), card: { title: 'Radiohead' } },
          {
            key: albumKey(mb(releaseGroup)),
            card: {
              title: 'OK Computer',
              year: 1997,
              details: { genres: ['Alternative Rock', 'post-grunge', 'mandopop', 'industrial'], posterPath: cover },
            },
          },
          {
            key: albumTrackKey(mb(releaseGroup), 1, 1),
            indexNumber: 1,
            parentIndexNumber: 1,
            card: { title: 'Airbag' },
          },
        ],
      },
      { storageId: instance.storage.id, objectKey: 'Music/Radiohead/OK Computer (1997)/01 Airbag.flac' },
    )

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient(`genres-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const read = async <T>(path: string) => {
      const res = await client.request(path)
      expect(res.status, path).toBe(200)
      return (await res.json()) as T
    }
    type Item = JellyfinItem & { Genres?: string[]; ImageTags?: Record<string, string> }

    const genres = (await read<{ Items: Item[] }>(`/MusicGenres?UserId=${userId}&Recursive=true&SortBy=SortName`)).Items
    expect(genres.map((g) => g.Name)).toEqual(['C-Pop', 'Other', 'Rock'])
    for (const genre of genres) {
      const tag = `${genre.Name.toLowerCase()}-v1`
      expect(genre).toMatchObject({ Type: 'MusicGenre', ImageTags: { Primary: tag }, ChildCount: 2 })
      const id = encodeURIComponent(genre.Id)
      expect(await read(`/Users/${userId}/Items/${id}`)).toMatchObject({
        Name: genre.Name,
        ImageTags: { Primary: tag },
      })
      for (const [type, name] of [
        ['Audio', 'Airbag'],
        ['MusicAlbum', 'OK Computer'],
      ]) {
        const { Items } = await read<{ Items: Item[] }>(
          `/Users/${userId}/Items?GenreIds=${id}&IncludeItemTypes=${type}&Recursive=true`,
        )
        expect(Items).toEqual([expect.objectContaining({ Name: name, Genres: ['Rock', 'C-Pop', 'Other'] })])
        if (type === 'MusicAlbum') expect(Items[0]?.ImageTags?.Primary).toBe('front-500')
      }
      for (const path of [`Items/${id}`, `MusicGenres/${genre.Name}`]) {
        const image = await client.request(`/${path}/Images/Primary?tag=${tag}`, { redirect: 'manual' })
        expect(image.status).toBe(302)
        expect(image.headers.get('location')).toMatch(new RegExp(`/music-genres/${tag}[.]png$`))
      }
    }
  })

  it('leaves the SPA and /api to their own handlers', async () => {
    const health = await worker.fetch(new Request('https://app.test/api/health'), testEnv, createExecutionContext())
    expect(await health.json()).toEqual({ ok: true, name: 'airtrove' })
    const info = await jellyfinClient('probe').request('/System/Info/Public')
    expect(info.status).toBe(200)
    expect(await info.json()).toMatchObject({ ServerName: 'Airtrove', LocalAddress: SERVER })
  })
})

interface JellyfinUserData {
  PlaybackPositionTicks: number
  Played: boolean
}

describe('web playback and Jellyfin clients', () => {
  async function filmInLibrary(infoHash: string) {
    stubUpstreams()
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    await archiveRelease(
      { ...instance, ...agent },
      { mediaKey: 'tmdb:movie:550', title: 'Fight.Club.1999.1080p', infoHash, fileName: 'Fight Club.mkv' },
    )
    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient(`infuse-${infoHash.slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const [movie] = await listItems(client, userId as string, 'Movie')
    const userData = async () => {
      const res = await client.request(`/Users/${userId}/Items/${movie.Id}`)
      expect(res.status).toBe(200)
      return ((await res.json()) as { UserData: JellyfinUserData }).UserData
    }
    return { cookie: instance.admin.cookie, client, userId: userId as string, movie, userData }
  }

  it('shares one place in a film between the web player and a Jellyfin client [spec: playback/shared-progress]', async () => {
    const { cookie, client, userId, movie, userData } = await filmInLibrary('5'.repeat(40))

    const reported = await apiFetch('/api/movie-playback-states/550', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ positionSeconds: 46 * 60, durationSeconds: 139 * 60, stopped: true }),
    })
    expect(reported.status).toBe(200)
    expect(await reported.json()).toEqual({ tracked: true, played: false })
    expect(await userData()).toMatchObject({ PlaybackPositionTicks: 46 * TICKS_PER_MINUTE, Played: false })

    const stopped = await client.request('/Sessions/Playing/Stopped', {
      method: 'POST',
      body: JSON.stringify({ ItemId: movie.Id, PositionTicks: 70 * TICKS_PER_MINUTE }),
    })
    expect(stopped.status).toBe(204)
    const web = await apiFetch('/api/movie-playback-states/550', { cookie })
    expect(web.status).toBe(200)
    expect(await web.json()).toEqual({
      positionSeconds: 70 * 60,
      durationSeconds: 139 * 60,
      played: false,
      tracked: true,
      intro: null,
      credits: null,
    })
    const elsewhere = await apiFetch('/api/series-playback-states/1399/seasons/1/episodes/1', { cookie })
    expect(await elsewhere.json()).toMatchObject({ tracked: false, positionSeconds: 0 })
    expect(userId).toBeTruthy()
  })

  it("says where an episode's opening and credits are [spec: playback/markers-from-the-marker-source]", async () => {
    stubUpstreams({}, (url) => {
      if (url.hostname !== 'api.introdb.app') return null
      if (url.searchParams.get('imdb_id') !== 'tt0944947') return new Response(null, { status: 400 })
      if (url.searchParams.get('episode') === '2') return new Response(null, { status: 404 })
      return Response.json({
        intro: { start_sec: 30, end_sec: 95 },
        outro: { start_sec: 3150, end_sec: 3240 },
      })
    })
    const instance = await configureInstance()
    for (const episode of [1, 2]) {
      await fileVideo({
        storageId: instance.storage.id,
        tmdbId: 1399,
        mediaType: 'series',
        season: 1,
        episode,
        imdbId: 'tt0944947',
        fileName: `Game of Thrones - S01E0${episode}.mkv`,
      })
    }
    const at = async (episode: number) => {
      const res = await apiFetch(`/api/series-playback-states/1399/seasons/1/episodes/${episode}`, {
        cookie: instance.admin.cookie,
      })
      expect(res.status).toBe(200)
      return res.json()
    }

    expect(await at(1)).toMatchObject({
      intro: { start: 30, end: 95 },
      credits: { start: 3150, end: 3240 },
    })
    expect(await at(2)).toMatchObject({ intro: null, credits: null })
  })

  it("gives a Jellyfin client an episode's opening and credits as media segments [spec: playback/markers-from-the-marker-source]", async () => {
    stubUpstreams({}, (url) => {
      if (url.hostname !== 'api.introdb.app') return null
      if (url.searchParams.get('imdb_id') !== 'tt0944947') return new Response(null, { status: 400 })
      if (url.searchParams.get('episode') === '2') return new Response(null, { status: 404 })
      return Response.json({
        intro: { start_sec: 30, end_sec: 95 },
        outro: { start_sec: 3150, end_sec: 3240 },
      })
    })
    const instance = await configureInstance()
    for (const episode of [1, 2]) {
      await fileVideo({
        storageId: instance.storage.id,
        tmdbId: 1399,
        mediaType: 'series',
        season: 1,
        episode,
        imdbId: 'tt0944947',
        fileName: `Game of Thrones - S01E0${episode}.mkv`,
      })
    }
    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('segments-tv')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const episodes = await listItems(client, userId as string, 'Episode')
    const segments = async (episode: number) => {
      const item = episodes.find((entry) => entry.IndexNumber === episode)
      const res = await client.request(`/MediaSegments/${item?.Id}`)
      expect(res.status).toBe(200)
      return res.json()
    }

    expect(await segments(1)).toMatchObject({
      Items: [
        { Type: 'Intro', StartTicks: 300_000_000, EndTicks: 950_000_000 },
        { Type: 'Outro', StartTicks: 31_500_000_000, EndTicks: 32_400_000_000 },
      ],
    })
    expect(await segments(2)).toMatchObject({ Items: [] })
  })

  it('records an IMDb id on card refresh for an existing film and series without duplicating ids [spec: metadata/refresh-backfills-imdb-id]', async () => {
    stubUpstreams({}, (url) => {
      if (url.hostname !== 'api.introdb.app') return null
      if (url.searchParams.get('imdb_id') !== 'tt0944947') return new Response(null, { status: 400 })
      return Response.json({
        intro: { start_sec: 30, end_sec: 95 },
        outro: { start_sec: 3150, end_sec: 3240 },
      })
    })
    const instance = await configureInstance()
    await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 550,
      mediaType: 'movie',
      fileName: 'Fight Club (1999).mkv',
    })
    await fileVideo({
      storageId: instance.storage.id,
      tmdbId: 1399,
      mediaType: 'series',
      season: 1,
      episode: 1,
      fileName: 'Game of Thrones - S01E01.mkv',
    })

    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient('refresh-imdb')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const before = await listItems(client, userId as string, 'Movie,Series')
    expect(before.find((item) => item.Type === 'Movie')?.ProviderIds).toEqual({ Tmdb: '550' })
    expect(before.find((item) => item.Type === 'Series')?.ProviderIds).toEqual({ Tmdb: '1399' })

    const deps = createDeps(testEnv)
    await expect(refreshLibraryMetadata(deps, CREDENTIALS_SECRET)).resolves.toEqual({ refreshed: 3, failed: 0 })

    const after = await listItems(client, userId as string, 'Movie,Series')
    expect(after.find((item) => item.Type === 'Movie')?.ProviderIds).toEqual({ Tmdb: '550', Imdb: 'tt0137523' })
    expect(after.find((item) => item.Type === 'Series')?.ProviderIds).toEqual({ Tmdb: '1399', Imdb: 'tt0944947' })

    const markers = await apiFetch('/api/series-playback-states/1399/seasons/1/episodes/1', {
      cookie: instance.admin.cookie,
    })
    expect(markers.status).toBe(200)
    expect(await markers.json()).toMatchObject({
      intro: { start: 30, end: 95 },
      credits: { start: 3150, end: 3240 },
    })

    await env.DB.prepare('UPDATE jf_media_items SET refreshed_at = 0').run()
    await expect(refreshLibraryMetadata(deps, CREDENTIALS_SECRET)).resolves.toEqual({ refreshed: 3, failed: 0 })
    const rows = await env.DB.prepare(
      'SELECT provider, external_id FROM jf_media_item_external_ids WHERE deleted_at IS NULL ORDER BY provider, external_id',
    ).all<{ provider: string; external_id: string }>()
    expect(rows.results).toEqual([
      { provider: 'imdb', external_id: 'tt0137523' },
      { provider: 'imdb', external_id: 'tt0944947' },
      { provider: 'tmdb-movie', external_id: '550' },
      { provider: 'tmdb-tv', external_id: '1399' },
    ])
  })

  it('keeps watched as one mark for the library and Jellyfin clients', async () => {
    const { cookie, client, userId, movie, userData } = await filmInLibrary('6'.repeat(40))
    const watchedAt = async () => {
      const res = await apiFetch('/api/library-states', { cookie })
      const { items } = (await res.json()) as { items: Array<{ mediaKey: string; watchedAt: string | null }> }
      return items.find((item) => item.mediaKey === 'tmdb:movie:550')?.watchedAt ?? null
    }
    expect(await watchedAt()).toBeNull()

    const played = await client.request(`/Users/${userId}/PlayedItems/${movie.Id}`, { method: 'POST' })
    expect(played.status).toBe(200)
    expect(await watchedAt()).not.toBeNull()

    const unwatched = await apiFetch(`/api/library-items/${encodeURIComponent('tmdb:movie:550')}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ status: 'saved' }),
    })
    expect(unwatched.status).toBe(200)
    expect(await userData()).toMatchObject({ Played: false })
    expect(await watchedAt()).toBeNull()

    const watched = await apiFetch(`/api/library-items/${encodeURIComponent('tmdb:movie:550')}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ status: 'watched' }),
    })
    expect(watched.status).toBe(200)
    expect(await userData()).toMatchObject({ Played: true })

    const removed = await apiFetch(`/api/library-items/${encodeURIComponent('tmdb:movie:550')}`, {
      method: 'DELETE',
      cookie,
    })
    expect(removed.status).toBe(204)
    expect(await userData()).toMatchObject({ Played: false })
    expect(await watchedAt()).toBeNull()
  })

  it('lists where a member left off for Home, one entry a series [spec: home/continue-watching]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    await archiveRelease(
      { ...instance, ...agent },
      {
        mediaKey: 'tmdb:movie:550',
        title: 'Fight.Club.1999.1080p',
        infoHash: 'a'.repeat(40),
        fileName: 'Fight Club.mkv',
      },
    )
    await archiveRelease(
      { ...instance, ...agent },
      {
        mediaKey: 'tmdb:tv:1399',
        title: 'Game.of.Thrones.S01E01.1080p',
        infoHash: 'b'.repeat(40),
        fileName: 'Game of Thrones - S01E01.mkv',
      },
    )
    const { cookie, userId } = instance.admin
    const report = async (path: string, positionSeconds: number) => {
      const res = await apiFetch(path, {
        method: 'PUT',
        cookie,
        body: JSON.stringify({ positionSeconds, durationSeconds: null, stopped: true }),
      })
      expect(await res.json()).toMatchObject({ tracked: true, played: false })
    }
    await report('/api/movie-playback-states/550', 46 * 60)
    await report('/api/series-playback-states/1399/seasons/1/episodes/1', 20 * 60)
    await env.DB.prepare(
      `UPDATE jf_user_playback SET last_played_at = CASE
         WHEN position_ticks = ? THEN ? ELSE ? END
       WHERE user_id = ?`,
    )
      .bind(
        46 * TICKS_PER_MINUTE,
        Date.parse('2026-12-01T10:00:00.000Z'),
        Date.parse('2026-12-01T21:00:00.000Z'),
        userId,
      )
      .run()
    const list = async () => {
      const res = await apiFetch('/api/continue-watching', { cookie })
      expect(res.status).toBe(200)
      return ((await res.json()) as { items: Array<Record<string, unknown>> }).items
    }

    expect(await list()).toEqual([
      expect.objectContaining({
        kind: 'episode',
        tmdbId: 1399,
        seasonNumber: 1,
        episodeNumber: 1,
        title: 'Game of Thrones',
        episodeTitle: 'Winter Is Coming',
        positionSeconds: 20 * 60,
        durationSeconds: 62 * 60,
        lastPlayedAt: '2026-12-01T21:00:00.000Z',
      }),
      expect.objectContaining({ kind: 'movie', tmdbId: 550, title: 'Fight Club', positionSeconds: 46 * 60 }),
    ])

    await report('/api/movie-playback-states/550', 10)
    expect((await list()).map((item) => item.tmdbId)).toEqual([1399])

    const other = await signIn(`viewer-${crypto.randomUUID().slice(0, 8)}`, 'user')
    expect(await (await apiFetch('/api/continue-watching', { cookie: other.cookie })).json()).toEqual({
      items: [],
      pagination: onePage(0),
    })
    expect((await apiFetch('/api/continue-watching?limit=0', { cookie })).status).toBe(422)
    expect((await apiFetch('/api/continue-watching')).status).toBe(401)

    const recent = await apiFetch('/api/recent-library-titles?limit=40', { cookie: other.cookie })
    expect(recent.status).toBe(200)
    const { items } = (await recent.json()) as { items: Array<{ mediaKey: string; newEpisodes: unknown }> }
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mediaKey: 'tmdb:tv:1399', newEpisodes: null }),
        expect.objectContaining({ mediaKey: 'tmdb:movie:550', newEpisodes: null }),
      ]),
    )
    expect((await apiFetch('/api/recent-library-titles?limit=41', { cookie })).status).toBe(422)
  })

  it('reads what a member watched across a series and where they go on [spec: playback/shared-progress]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    for (const [episode, infoHash] of [
      [1, '7'.repeat(40)],
      [2, '8'.repeat(40)],
    ] as const) {
      await archiveRelease(
        { ...instance, ...agent },
        {
          mediaKey: 'tmdb:tv:1399',
          title: `Game.of.Thrones.S01E0${episode}.1080p`,
          infoHash,
          fileName: `Game of Thrones - S01E0${episode}.mkv`,
        },
      )
    }
    const { cookie } = instance.admin
    const read = async () => {
      const res = await apiFetch('/api/series-playback-states/1399', { cookie })
      expect(res.status).toBe(200)
      return res.json()
    }
    expect(await read()).toEqual({ episodes: [], upNext: null })

    const appPassword = await createAppPassword(cookie)
    const client = jellyfinClient('tv-box')
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const first = (await listItems(client, userId as string, 'Episode')).find(
      (item) => item.Name === 'Winter Is Coming',
    )
    const played = await client.request(`/Users/${userId}/PlayedItems/${first?.Id}`, { method: 'POST' })
    expect(played.status).toBe(200)
    const reported = await apiFetch('/api/series-playback-states/1399/seasons/1/episodes/2', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ positionSeconds: 20 * 60, durationSeconds: 56 * 60, stopped: true }),
    })
    expect(await reported.json()).toEqual({ tracked: true, played: false })

    const state = (await read()) as { episodes: Array<Record<string, unknown>>; upNext: unknown }
    expect(state.episodes).toEqual([
      expect.objectContaining({ seasonNumber: 1, episodeNumber: 1, positionSeconds: 0, played: true }),
      expect.objectContaining({ seasonNumber: 1, episodeNumber: 2, positionSeconds: 20 * 60, played: false }),
    ])
    expect(state.upNext).toEqual({ seasonNumber: 1, episodeNumber: 2 })
    const missing = await apiFetch('/api/series-playback-states/0', { cookie })
    expect(missing.status).toBe(422)
  })

  it('makes Saved in Airtrove Favourite in a Jellyfin client, and back [spec: jellyfin/saved-is-favourite]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const { cookie } = instance.admin
    const saved = await apiFetch(`/api/library-items/${encodeURIComponent('tmdb:movie:550')}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ status: 'saved' }),
    })
    expect(saved.status).toBe(200)
    const savedKeys = async () => {
      const res = await apiFetch('/api/library-items?kind=movie&page=1&pageSize=20', { cookie })
      expect(res.status).toBe(200)
      const { items } = (await res.json()) as { items: Array<{ mediaKey: string; held: boolean }> }
      return items
    }
    expect(await savedKeys()).toEqual([expect.objectContaining({ mediaKey: 'tmdb:movie:550', held: false })])

    await fileVideo({ storageId: instance.storage.id, tmdbId: 550, mediaType: 'movie', fileName: 'Fight Club.mkv' })
    await fileVideo({ storageId: instance.storage.id, tmdbId: 27205, mediaType: 'movie', fileName: 'Inception.mkv' })
    const appPassword = await createAppPassword(cookie)
    const client = jellyfinClient(`fav-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const favourites = await client.request(
      `/Users/${userId}/Items?Recursive=true&IncludeItemTypes=Movie&Filters=IsFavorite`,
    )
    expect(favourites.status).toBe(200)
    const { Items } = (await favourites.json()) as { Items: JellyfinItem[] }
    expect(Items.map((item) => item.ProviderIds.Tmdb)).toEqual(['550'])

    const inception = (await listItems(client, userId as string, 'Movie')).find(
      (item) => item.ProviderIds.Tmdb === '27205',
    )
    const marked = await client.request(`/Users/${userId}/FavoriteItems/${inception?.Id}`, { method: 'POST' })
    expect(marked.status).toBe(200)
    expect((await savedKeys()).map((item) => [item.mediaKey, item.held]).sort()).toEqual([
      ['tmdb:movie:27205', true],
      ['tmdb:movie:550', true],
    ])
  })

  it('shows an episode played in a Jellyfin client as watched, and back', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const { cookie } = instance.admin
    for (const episode of [1, 2]) {
      await fileVideo({
        storageId: instance.storage.id,
        tmdbId: 1399,
        mediaType: 'series',
        season: 1,
        episode,
        fileName: `Game of Thrones - S01E0${episode}.mkv`,
      })
    }
    const appPassword = await createAppPassword(cookie)
    const client = jellyfinClient(`watch-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const episodes = await listItems(client, userId as string, 'Episode')
    expect(episodes).toHaveLength(2)
    const byNumber = episodes as Array<JellyfinItem & { IndexNumber: number }>
    const first = byNumber.find((item) => item.IndexNumber === 1)
    const second = byNumber.find((item) => item.IndexNumber === 2)

    const played = await client.request(`/Users/${userId}/PlayedItems/${first?.Id}`, { method: 'POST' })
    expect(played.status).toBe(200)
    const series = async () => {
      const res = await apiFetch('/api/series-playback-states/1399', { cookie })
      expect(res.status).toBe(200)
      return (await res.json()) as { episodes: Array<{ episodeNumber: number; played: boolean }> }
    }
    expect((await series()).episodes).toEqual([expect.objectContaining({ episodeNumber: 1, played: true })])

    const reported = await apiFetch('/api/series-playback-states/1399/seasons/1/episodes/2', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ positionSeconds: 56 * 60, durationSeconds: 56 * 60, stopped: true }),
    })
    expect(await reported.json()).toEqual({ tracked: true, played: true })
    const item = await client.request(`/Users/${userId}/Items/${second?.Id}`)
    expect(((await item.json()) as { UserData: { Played: boolean } }).UserData.Played).toBe(true)

    const watched = await apiFetch('/api/library-items?kind=tv&status=watched&page=1&pageSize=20', { cookie })
    const { items } = (await watched.json()) as { items: Array<{ mediaKey: string; watchedAt: string | null }> }
    expect(items).toEqual([expect.objectContaining({ mediaKey: 'tmdb:tv:1399', watchedAt: expect.any(String) })])
  })

  it('shows a client no work the library does not hold [spec: jellyfin/unheld-hidden]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const { cookie } = instance.admin
    const saved = await apiFetch(`/api/library-items/${encodeURIComponent('tmdb:movie:550')}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ status: 'saved' }),
    })
    expect(saved.status).toBe(200)
    const song = {
      provider: 'netease',
      externalId: '186016',
      mediaKey: 'netease:track:186016',
      title: 'Unheld Song',
      artists: ['Nobody'],
      release: null,
      coverUrl: null,
      durationMs: 200_000,
      isrcs: [],
    }
    const liked = await apiFetch(`/api/favorite-songs/${encodeURIComponent(song.mediaKey)}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ track: song }),
    })
    expect(liked.status).toBe(204)
    const favourites = await apiFetch('/api/favorite-songs', { cookie })
    const page = (await favourites.json()) as { items: Array<{ mediaKey: string; held: boolean }> }
    expect(page.items).toEqual([expect.objectContaining({ mediaKey: song.mediaKey, held: false })])

    const appPassword = await createAppPassword(cookie)
    const client = jellyfinClient(`hidden-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    const names = async (path: string) => {
      const res = await client.request(path)
      expect(res.status).toBe(200)
      return ((await res.json()) as { Items: JellyfinItem[] }).Items.map((item) => item.Name)
    }
    const views = await names(`/Users/${userId}/Views`)
    expect(views).not.toContain('Fight Club')
    const listed = [
      ...(await names(`/Users/${userId}/Items?Recursive=true`)),
      ...(await names(`/Users/${userId}/Items?Recursive=true&Filters=IsFavorite`)),
      ...(await names(`/Users/${userId}/Items?Recursive=true&SearchTerm=Fight`)),
      ...(await names(`/Users/${userId}/Items?Recursive=true&SearchTerm=Unheld`)),
      ...(await names(`/Users/${userId}/Items/Resume`)),
    ]
    const playlists = (await client
      .request(`/Users/${userId}/Items?Recursive=true&IncludeItemTypes=Playlist`)
      .then((res) => res.json())) as { Items: JellyfinItem[] }
    for (const item of playlists.Items) listed.push(...(await names(`/Playlists/${item.Id}/Items?UserId=${userId}`)))
    expect(listed).not.toContain('Fight Club')
    expect(listed).not.toContain('Title 550')
    expect(listed).not.toContain(song.title)
  })

  it("lists a saved film, album and book on each kind's Saved [spec: saved/one-list-every-kind]", async () => {
    const releaseGroup = crypto.randomUUID()
    stubUpstreams({}, (url) => {
      if (url.pathname === `/api/music/albums/${mb(releaseGroup)}`) return Response.json(composedAlbum(releaseGroup))
      if (url.pathname.endsWith('/api/mirrors/providers')) return new Response('down', { status: 503 })
      if (url.hostname.includes('openlibrary') || url.hostname.includes('musicbrainz'))
        return new Response('not found', { status: 404 })
      return null
    })
    const instance = await configureInstance()
    const { cookie } = instance.admin
    const book = 'airmeta:book:019ff41a-7da6-708f-8b05-44d4d0373688'
    for (const [mediaKey, body] of [
      ['tmdb:movie:550', { status: 'saved' }],
      [`airmeta:album:${mb(releaseGroup)}`, { status: 'saved' }],
      [book, { status: 'saved', readingPreview: { title: 'The Dispossessed', coverUrl: 'https://covers.test/d.jpg' } }],
    ] as const) {
      const res = await apiFetch(`/api/library-items/${encodeURIComponent(mediaKey)}`, {
        method: 'PUT',
        cookie,
        body: JSON.stringify(body),
      })
      expect(res.status, mediaKey).toBe(200)
    }
    const saved = async (kind: string) => {
      const res = await apiFetch(`/api/library-items?kind=${kind}&page=1&pageSize=20`, { cookie })
      expect(res.status).toBe(200)
      const { items } = (await res.json()) as {
        items: Array<{
          mediaKey: string
          title: string
          posterUrl?: string | null
          coverUrl?: string | null
          held: boolean
        }>
      }
      return items.map((item) => ({
        mediaKey: item.mediaKey,
        title: item.title,
        artwork: Boolean(item.posterUrl ?? item.coverUrl),
        held: item.held,
      }))
    }
    expect(await saved('movie')).toEqual([
      { mediaKey: 'tmdb:movie:550', title: 'Fight Club', artwork: true, held: false },
    ])
    expect(await saved('music')).toEqual([
      { mediaKey: `airmeta:album:${mb(releaseGroup)}`, title: 'OK Computer', artwork: true, held: false },
    ])
    expect(await saved('book')).toEqual([{ mediaKey: book, title: 'The Dispossessed', artwork: true, held: false }])
  })

  it('remembers the default player per person', async () => {
    const person = await signIn(`viewer-${crypto.randomUUID().slice(0, 8)}`, 'user')
    const other = await signIn(`viewer-${crypto.randomUUID().slice(0, 8)}`, 'user')
    const read = async (cookie: string) =>
      (await (await apiFetch('/api/account/player-preferences', { cookie })).json()) as { defaultPlayer: string }

    expect(await read(person.cookie)).toEqual({ defaultPlayer: 'web' })
    const saved = await apiFetch('/api/account/player-preferences', {
      method: 'PUT',
      cookie: person.cookie,
      body: JSON.stringify({ defaultPlayer: 'infuse' }),
    })
    expect(saved.status).toBe(200)
    expect(await read(person.cookie)).toEqual({ defaultPlayer: 'infuse' })
    expect(await read(other.cookie)).toEqual({ defaultPlayer: 'web' })
    const invalid = await apiFetch('/api/account/player-preferences', {
      method: 'PUT',
      cookie: person.cookie,
      body: JSON.stringify({ defaultPlayer: 'quicktime' }),
    })
    expect(invalid.status).toBe(422)
  })
})

describe('collections and playlists shared with Jellyfin clients', () => {
  it('lists and plays the filed library songs of a synced playlist in order [spec: music/playlists/in-jellyfin]', async () => {
    stubUpstreams()
    const { storage } = await configureInstance()
    const member = await signIn('listener', 'user')
    const { songsRepo } = testLibrary()
    const { playlistsRepo } = testShelf()
    const [second, waiting, first] = await songsRepo.record(
      ['second', 'waiting', 'first'].map((externalId) => ({
        provider: 'netease',
        externalId,
        title: `Synced ${externalId}`,
        artists: [],
        coverUrl: null,
        durationMs: null,
        album: null,
      })),
    )
    const albumId = mb(crypto.randomUUID())
    const slots = [
      { sourceId: second, songId: mb(crypto.randomUUID()), title: 'Second', position: 2 },
      { sourceId: waiting, songId: mb(crypto.randomUUID()), title: 'Waiting', position: 3 },
      { sourceId: first, songId: mb(crypto.randomUUID()), title: 'First', position: 1 },
    ]
    for (const song of slots) {
      await songsRepo.identify(
        song.sourceId,
        { songKey: airMetaKey('song', song.songId), albumKey: airMetaKey('album', albumId) },
        Date.now(),
      )
    }
    const list = await playlistsRepo.create({
      ownerUserId: member.userId,
      name: 'Synced',
      itemIds: [second, waiting, first],
    })
    const file = (song: (typeof slots)[number]) =>
      fileObject(
        {
          collection: 'music',
          items: [
            { key: albumKey(albumId), card: { title: 'Filed album' } },
            {
              key: albumTrackKey(albumId, 1, song.position),
              card: { title: song.title },
              externalIds: [{ provider: PROVIDERS.airmetaSong, externalId: song.songId }],
              indexNumber: song.position,
              parentIndexNumber: 1,
            },
          ],
        },
        { storageId: storage.id, objectKey: `Music/Filed album/${song.title}.flac` },
      )
    const firstFile = await file(slots[2])
    const secondFile = await file(slots[0])
    expect([firstFile.itemId, secondFile.itemId]).toEqual([first, second])
    const password = await createAppPassword(member.cookie)
    const client = jellyfinClient('synced-playlist')
    const session = await client.signIn(member.name, password.password)
    expect(session.status).toBe(200)
    const userItems = `/Users/${session.userId}/Items`
    const read = async <T>(path: string): Promise<T> => {
      const response = await client.request(path)
      expect(response.status).toBe(200)
      return (await response.json()) as T
    }
    const entries = `/Playlists/${list.id}/Items?UserId=${session.userId}`
    const expectItems = async (path: string, ids: string[]) => {
      const result = await read<{ Items: JellyfinItem[]; TotalRecordCount: number }>(path)
      expect(result.TotalRecordCount).toBe(ids.length)
      expect(result.Items.map((item) => item.Id)).toEqual(ids)
    }
    await expectItems(entries, [secondFile.itemId, firstFile.itemId])
    await expectItems(`${userItems}?ParentId=${list.id}`, [secondFile.itemId, firstFile.itemId])
    expect(await read(`${userItems}/${list.id}`)).toMatchObject({ ChildCount: 2 })
    for (const filed of [secondFile, firstFile]) {
      const playback = await client.request(`/Items/${filed.itemId}/PlaybackInfo`, { method: 'POST', body: '{}' })
      expect(playback.status).toBe(200)
      const { MediaSources } = (await playback.json()) as { MediaSources: Array<{ DirectStreamUrl: string }> }
      const stream = await client.request(MediaSources[0].DirectStreamUrl)
      expect(stream.status).toBe(302)
      expect(decodeURIComponent(new URL(stream.headers.get('Location') ?? '').pathname)).toContain(filed.key)
    }
    const waitingFile = await file(slots[1])
    expect(waitingFile.itemId).toBe(waiting)
    await expectItems(entries, [secondFile.itemId, waitingFile.itemId, firstFile.itemId])
    expect(await listItems(client, session.userId as string, 'Playlist')).toEqual([
      expect.objectContaining({ Id: list.id, ChildCount: 3 }),
    ])
  })

  async function libraryWithFilms() {
    stubUpstreams()
    const instance = await configureInstance()
    const agent = await connectDownloader(instance.admin.cookie)
    for (const [tmdbId, title, infoHash] of [
      [550, 'Fight.Club.1999.1080p', 'a'.repeat(40)],
      [27205, 'Inception.2010.1080p', 'b'.repeat(40)],
    ] as const) {
      await archiveRelease(
        { ...instance, ...agent },
        { mediaKey: `tmdb:movie:${tmdbId}`, title, infoHash, fileName: `${title}.mkv` },
      )
    }
    const appPassword = await createAppPassword(instance.admin.cookie)
    const client = jellyfinClient(`infuse-${crypto.randomUUID().slice(0, 4)}`)
    const { userId } = await client.signIn(instance.admin.name, appPassword.password)
    return { cookie: instance.admin.cookie, client, userId: userId as string }
  }

  it('serves an empty Top rated collection on a new instance [spec: collections/top-rated-empty]', async () => {
    const { cookie } = await signIn('member', 'user')
    const response = await apiFetch('/api/collections/smart-top-rated', { cookie })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      id: 'smart-top-rated',
      source: 'smart',
      name: 'Top rated',
      parts: [],
      tmdbCollectionId: null,
      overview: null,
      posterUrl: null,
      backdropUrl: null,
    })
    expect((await apiFetch('/api/collections/missing', { cookie })).status).toBe(404)
  })

  it('keeps film series and smart collections that Jellyfin clients see [spec: collections/system-rebuilt]', async () => {
    const { cookie, client, userId } = await libraryWithFilms()
    const deps = createDeps(testEnv)
    expect(await reconcileCollections(deps, { onlyWhenChanged: true })).toBe(true)
    expect(await reconcileCollections(deps, { onlyWhenChanged: true })).toBe(false)

    const listed = await apiFetch('/api/collections', { cookie })
    expect(listed.status).toBe(200)
    const { items } = (await listed.json()) as Collections
    const series = items.find((item) => item.source === 'tmdb')
    expect(series).toMatchObject({ name: 'Mind Benders', tmdbCollectionId: 1000, itemCount: 2 })
    expect(items.filter((item) => item.source === 'smart').map((item) => [item.id, item.itemCount])).toEqual([
      ['smart-top-rated', 1],
      ['smart-recent-added', 2],
    ])

    const page = await apiFetch(`/api/collections/${series?.id}?language=en-US`, { cookie })
    expect(page.status).toBe(200)
    const details = (await page.json()) as CollectionDetails
    expect(details.parts.map((part) => [part.media.title, part.state])).toEqual([
      ['Fight Club', 'library'],
      ['Inception', 'library'],
      ['Interstellar', 'missing'],
      ['Mind Benders 4', 'unreleased'],
    ])
    const byTmdb = await apiFetch('/api/tmdb-collections/1000', { cookie })
    expect(((await byTmdb.json()) as CollectionDetails).id).toBe(series?.id)
    const topRated = (await (
      await apiFetch('/api/collections/smart-top-rated', { cookie })
    ).json()) as CollectionDetails
    expect(topRated.parts.map((part) => part.media.id)).toEqual([550])
    expect((await apiFetch('/api/collections/missing', { cookie })).status).toBe(404)

    const boxSets = await listItems(client, userId, 'BoxSet')
    expect(boxSets.map((item) => item.Name).sort()).toEqual(
      ['Mind Benders Collection', '最近入库 (30 天内)', '高分精选 (≥ 8)'].sort(),
    )
  })

  it('shares playlists between the web and a Jellyfin client both ways', async () => {
    const { cookie, client, userId } = await libraryWithFilms()

    const created = await apiFetch('/api/playlists', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ name: 'Weekend', titles: [{ kind: 'movie', tmdbId: 550 }] }),
    })
    expect(created.status).toBe(201)
    const weekend = (await created.json()) as PlaylistDetails
    expect(created.headers.get('Location')).toBe(`https://app.test/api/playlists/${weekend.id}`)
    expect(weekend.entries).toEqual([expect.objectContaining({ kind: 'movie', tmdbId: 550, title: 'Fight Club' })])

    const playlists = await listItems(client, userId, 'Playlist')
    expect(playlists).toEqual([expect.objectContaining({ Id: weekend.id, Name: 'Weekend' })])
    const clientEntries = async (id: string) => {
      const res = await client.request(`/Playlists/${id}/Items?UserId=${userId}`)
      expect(res.status).toBe(200)
      return ((await res.json()) as { Items: Array<JellyfinItem & { PlaylistItemId: string }> }).Items
    }
    expect((await clientEntries(weekend.id)).map((item) => item.Name)).toEqual(['Fight Club'])

    const added = await apiFetch(`/api/playlists/${weekend.id}/entries`, {
      method: 'POST',
      cookie,
      body: JSON.stringify({ titles: [{ kind: 'movie', tmdbId: 27205 }] }),
    })
    expect(added.status).toBe(201)
    const [first, second] = ((await added.json()) as PlaylistDetails).entries
    const entryPath = new URL(added.headers.get('Location') as string).pathname
    expect(entryPath).toBe(`/api/playlists/${weekend.id}/entries/${second?.entryId}`)
    const entry = await apiFetch(entryPath, { cookie })
    expect(entry.status).toBe(200)
    expect(await entry.json()).toEqual(second)
    const moved = await apiFetch(`/api/playlists/${weekend.id}/entries/${second?.entryId}`, {
      method: 'PATCH',
      cookie,
      headers: { 'content-type': 'application/merge-patch+json' },
      body: JSON.stringify({ position: 0 }),
    })
    expect(moved.status).toBe(200)
    expect((await clientEntries(weekend.id)).map((item) => item.Name)).toEqual(['Inception', 'Fight Club'])
    const removed = await apiFetch(`/api/playlists/${weekend.id}/entries/${first?.entryId}`, {
      method: 'DELETE',
      cookie,
    })
    expect(removed.status).toBe(204)
    expect((await clientEntries(weekend.id)).map((item) => item.Name)).toEqual(['Inception'])

    const [inception] = await listItems(client, userId, 'Movie').then((items) =>
      items.filter((item) => item.Name === 'Inception'),
    )
    const fromClient = await client.request(
      `/Playlists?Name=${encodeURIComponent('From Infuse')}&Ids=${inception?.Id}`,
      {
        method: 'POST',
        body: '{}',
      },
    )
    expect(fromClient.status).toBe(200)
    const { Id } = (await fromClient.json()) as { Id: string }
    const web = (await (await apiFetch('/api/playlists', { cookie })).json()) as Playlists
    expect(web.items.map((item) => [item.name, item.videoCount]).sort()).toEqual([
      ['From Infuse', 1],
      ['Weekend', 1],
    ])
    const read = (await (await apiFetch(`/api/playlists/${Id}`, { cookie })).json()) as PlaylistDetails
    expect(read.entries).toEqual([expect.objectContaining({ kind: 'movie', tmdbId: 27205 })])

    const notHeld = await apiFetch(`/api/playlists/${Id}/entries`, {
      method: 'POST',
      cookie,
      body: JSON.stringify({ titles: [{ kind: 'movie', tmdbId: 13 }] }),
    })
    expect(notHeld.status).toBe(409)
    expect((await apiFetch(`/api/playlists/${Id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(await listItems(client, userId, 'Playlist')).toEqual([expect.objectContaining({ Name: 'Weekend' })])
  })

  it('reports the last path segment of an absolute playlist cover as its Primary tag, and serves it [spec: playlists/cover-tag]', async () => {
    const { client, userId } = await libraryWithFilms()
    const ABSOLUTE_COVER = 'https://img.example/playlist-covers/pl-cover/fb892e4afe819c1b.jpg'
    const ABSOLUTE_TAG = 'fb892e4afe819c1b'

    const [film] = await listItems(client, userId, 'Movie')
    const created = await client.request(`/Playlists?Name=${encodeURIComponent('Covers')}&Ids=${film?.Id}`, {
      method: 'POST',
      body: '{}',
    })
    expect(created.status).toBe(200)
    const playlistId = ((await created.json()) as { Id: string }).Id

    await testShelf().playlistsRepo.setCover(playlistId, ABSOLUTE_COVER)

    const detail = await client.request(`/Users/${userId}/Items/${playlistId}`)
    expect(detail.status).toBe(200)
    expect(((await detail.json()) as { ImageTags: Record<string, string> }).ImageTags.Primary).toBe(ABSOLUTE_TAG)

    const image = await client.request(`/Items/${playlistId}/Images/Primary`, { redirect: 'manual' })
    expect(image.status).toBe(302)
    expect(image.headers.get('location')).toBe(ABSOLUTE_COVER)
  })
})

function composedAlbum(releaseGroup: string, artist = crypto.randomUUID()) {
  return {
    ...albumAnswer({
      id: mb(releaseGroup),
      title: 'OK Computer',
      artist: { id: mb(artist), name: 'Radiohead' },
      firstReleaseDate: '1997-05-21',
      release: { mbid: crypto.randomUUID(), date: '1997-05-21' },
      tracks: [
        { position: 1, title: 'Airbag', song: mb(crypto.randomUUID()), length: 284000 },
        { position: 2, title: 'Paranoid Android', song: mb(crypto.randomUUID()), length: 383000 },
      ],
    }),
    fallbackImageUrl: `https://coverartarchive.org/release-group/${releaseGroup}/front`,
  }
}

it('[spec: cloud-drives/uc-playback-refused] answers a UC playback refusal on the Jellyfin video stream route with its message', async () => {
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
  await fileVideo({
    storageId,
    tmdbId: 27205,
    mediaType: 'movie',
    fileName: 'Inception (2010).mkv',
    objectKey: 'Inception (2010).mkv',
    sizeBytes: 100,
  })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === '/1/clouddrive/file/sort') {
      const list = [{ fid: 'film', file_name: 'Inception (2010).mkv', file: true, size: 100 }]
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
  const admin = await signIn(`uc-refused-${crypto.randomUUID().slice(0, 8)}`, 'admin')
  const appPassword = await createAppPassword(admin.cookie)
  const client = jellyfinClient('uc-refused-tv')
  const { userId } = await client.signIn(admin.name, appPassword.password)
  const item = (await listItems(client, userId as string, 'Movie')).find(
    (candidate) => candidate.ProviderIds.Tmdb === '27205',
  )
  expect(item).toBeDefined()
  const stream = await play(client, item?.Id as string)
  expect(stream.status).toBe(500)
  const text = await stream.text()
  expect(text).not.toContain('UC advert clip')
  expect(JSON.parse(text)).toEqual({
    error:
      "This UC account can't play this file outside UC. UC may still be preparing a version that can: try again in a few minutes.",
  })
})

it('[spec: jellyfin/stalled-drive-retried] dials a stalled drive again when a Jellyfin client plays a film', async () => {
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
  const film = await fileVideo({
    storageId,
    tmdbId: 27205,
    mediaType: 'movie',
    fileName: 'Inception (2010).mp4',
    objectKey: 'Inception (2010).mp4',
    sizeBytes: 100,
  })
  const playUrl = 'https://video-play-c-zb.drive.quark.cn/film.mp4?auth_key=one'
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === '/1/clouddrive/file/sort') {
      const list = [{ fid: 'film', file_name: 'Inception (2010).mp4', file: true, size: 100 }]
      return Response.json({ status: 200, code: 0, data: { list }, metadata: { _total: 1, _page: 1, _size: 100 } })
    }
    if (url.pathname === '/1/clouddrive/file/v2/play') {
      return Response.json({
        status: 200,
        code: 0,
        data: { video_list: [{ resolution: 'low', accessable: true, video_info: { url: playUrl } }] },
      })
    }
    if (request.url === playUrl) return new Response(null, { status: 522 })
    throw new Error(`Unexpected upstream call: ${url.href}`)
  })

  const connections: Array<{ hostname: string; port: number }> = []
  const requestTexts: string[] = []
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  vi.doMock('cloudflare:sockets', () => ({
    connect: (address: { hostname: string; port: number }) => {
      connections.push({ hostname: address.hostname, port: address.port })
      let request = ''
      let resolveClosed!: () => void
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const readable = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      let ended = false
      const closeReadable = () => {
        if (ended) return
        ended = true
        controller.close()
      }
      const close = async () => {
        closeReadable()
        resolveClosed()
      }
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          request += decoder.decode(chunk, { stream: true })
          if (!request.includes('\r\n\r\n')) return
          requestTexts.push(request)
          controller.enqueue(
            encoder.encode(
              'HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes 0-3/100\r\nContent-Length: 4\r\n\r\nfilm',
            ),
          )
          closeReadable()
        },
      })
      let tlsSocket: unknown
      const rawSocket = {
        readable,
        writable,
        closed,
        opened: Promise.resolve({}),
        upgraded: false,
        secureTransport: 'starttls',
        close,
        startTls: () => tlsSocket,
      }
      tlsSocket = {
        readable,
        writable,
        closed,
        opened: Promise.resolve({}),
        upgraded: true,
        secureTransport: 'on',
        close,
        startTls: () => tlsSocket,
      }
      return rawSocket
    },
  }))
  try {
    const admin = await signIn(`quark-retried-${crypto.randomUUID().slice(0, 8)}`, 'admin')
    const appPassword = await createAppPassword(admin.cookie)
    const client = jellyfinClient('quark-tv')
    const { userId } = await client.signIn(admin.name, appPassword.password)
    const item = (await listItems(client, userId as string, 'Movie')).find(
      (candidate) => candidate.ProviderIds.Tmdb === '27205',
    )
    expect(item).toBeDefined()
    const stream = await client.request(`/Videos/${item!.Id}/stream?static=true&mediaSourceId=${film.id}`, {
      headers: { Range: 'bytes=0-3' },
    })
    expect(stream.status).toBe(206)
    expect(stream.headers.get('Content-Range')).toBe('bytes 0-3/100')
    expect(await stream.text()).toBe('film')
    expect(connections.length).toBeGreaterThan(0)
    for (const connection of connections) {
      expect(connection.hostname.toLowerCase()).toBe('video-play-c-zb.drive.quark.cn')
      expect(connection.port).toBe(443)
    }
    expect(requestTexts.length).toBeGreaterThan(0)
    for (const text of requestTexts) {
      expect(text).toContain('Range: bytes=0-3')
      expect(text).toContain('Cookie: __pus=quark-secret')
      expect(text).not.toMatch(/x-emby/i)
      expect(text).not.toMatch(/authorization/i)
      expect(text).not.toMatch(/token=/i)
    }
  } finally {
    vi.doUnmock('cloudflare:sockets')
  }
})

it('[spec: jellyfin/path-names-storage] shows each version of a film under the name of its storage', async () => {
  const drives = [
    { name: 'Home S3', kind: 's3', bucket: 'media', options: {}, key: 'Airtrove/Movies/Film.mkv' },
    {
      name: 'My Drive',
      kind: 'google_drive',
      bucket: '1AbC',
      options: { folderPath: 'Media / Airtrove' },
      key: 'folder-id:1AbC/Movies/Film.mkv',
    },
  ]
  const tmdbId = 990_011
  for (const { name, kind, bucket, options, key } of drives) {
    const storageId = crypto.randomUUID()
    await env.DB.prepare(
      `INSERT INTO storages
         (id, name, kind, endpoint, bucket, credentials_encrypted, options_json, created_at, updated_at)
       VALUES (?, ?, ?, 'https://drive.test', ?, 'sealed', ?, 1, 1)`,
    )
      .bind(storageId, name, kind, bucket, JSON.stringify(options))
      .run()
    await fileVideo({ storageId, tmdbId, mediaType: 'movie', fileName: 'Film.mkv', objectKey: key })
  }
  const person = await signIn(`paths-${crypto.randomUUID().slice(0, 8)}`, 'user')
  const client = jellyfinClient('paths-tv')
  const { userId } = await client.signIn(person.name, (await createAppPassword(person.cookie)).password)
  const film = (await listItems(client, userId as string, 'Movie')).find(
    (item) => item.ProviderIds.Tmdb === String(tmdbId),
  )

  const read = async (path: string) => {
    const { MediaSources } = (await (await client.request(path)).json()) as { MediaSources: Array<{ Path: string }> }
    return MediaSources.map((source) => source.Path).sort()
  }
  const shown = ['/Home S3/Airtrove/Movies/Film.mkv', '/My Drive/Media/Airtrove/Movies/Film.mkv']
  expect(await read(`/Items/${film?.Id}/PlaybackInfo`)).toEqual(shown)
  expect(await read(`/Users/${userId}/Items/${film?.Id}`)).toEqual(shown)
})
