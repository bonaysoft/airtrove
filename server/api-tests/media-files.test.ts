import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { refileUnfiledUploads } from '@server/modules/acquisition'
import { downloadArchivedOf } from '@server/modules/acquisition/usecases/download-events'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import type { MediaFile } from '@shared/types/library'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { sessionCookie, sessionInsert } from './sessions'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.media-index.test'
const MOVIE_HASH = '1111111111111111111111111111111111111111'
const SERIES_HASH = '2222222222222222222222222222222222222222'

const testEnv = {
  ...env,
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

async function signIn(label: string, role: 'admin' | 'user') {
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

function stubUpstreams() {
  const uploads = new Map<string, Map<number, string>>()
  const tmdbRequests: string[] = []
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') {
      tmdbRequests.push(url.pathname)
      if (url.pathname.includes('/genre/')) return Response.json({ genres: [] })
      if (url.pathname === '/3/movie/550')
        return Response.json({
          id: 550,
          title: 'Fight Club',
          release_date: '1999-10-15',
          external_ids: { imdb_id: 'tt0137523' },
        })
      if (url.pathname === '/3/tv/1399/season/1') {
        return Response.json({
          season_number: 1,
          episodes: [1, 2].map((episode_number) => ({ episode_number, name: `Episode ${episode_number}` })),
        })
      }
      if (url.pathname === '/3/tv/1399') {
        return Response.json({
          id: 1399,
          name: 'Game of Thrones',
          first_air_date: '2011-04-17',
          external_ids: { imdb_id: 'tt0944947' },
        })
      }
      return new Response('not found', { status: 404 })
    }
    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
    if (request.method === 'HEAD') return new Response(null, { status: 200 })
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = `up-${crypto.randomUUID()}`
      uploads.set(uploadId, new Map())
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      )
    }
    if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
      const etag = `"part-${url.searchParams.get('partNumber')}"`
      uploads.get(url.searchParams.get('uploadId') ?? '')?.set(Number(url.searchParams.get('partNumber')), etag)
      return new Response(null, { headers: { ETag: etag } })
    }
    if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      return new Response(
        '<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>',
      )
    }
    return new Response('Unhandled mock S3 route', { status: 404 })
  })
  return { tmdbRequests }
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

async function configureInstance() {
  const admin = await signIn('index-admin', 'admin')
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
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_INDEX', secretAccessKey: 'SECRET_INDEX' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  const downloaderRes = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloaderRes.status).toBe(201)
  const downloader = (await downloaderRes.json()) as { id: string }
  const wsRes = await connectNode(apiFetch, admin.cookie, downloader.id)
  expect(wsRes.status).toBe(101)
  const ws = wsRes.webSocket as WebSocket
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  await welcome
  return { admin, storage, downloader, ws }
}

async function archiveRelease(
  instance: Awaited<ReturnType<typeof configureInstance>>,
  release: { mediaKey: string; title: string; infoHash: string; files: string[] },
) {
  const { userId, cookie } = instance.admin
  const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, release.mediaKey, {
    id: `item-${release.infoHash}`,
    downloadTarget: null,
    title: release.title,
    fileName: null,
    indexer: 'mock',
    size: 12,
    seeders: 10,
    leechers: 1,
    files: release.files.length,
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
  instance.ws.send(
    JSON.stringify({ type: 'task.metadata', downloadId: download.id, infoHash: release.infoHash, totalBytes: 12 }),
  )
  await waitFor(async () => {
    const body = (await (await apiFetch(`/api/downloads/${download.id}`, { cookie })).json()) as {
      infoHash: string | null
    }
    return body.infoHash === release.infoHash ? true : null
  })

  const auth = { Authorization: `Bearer ${assignment.uploadToken}` }
  const res = await apiFetch(`/api/downloads/${download.id}/manifest`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({
      files: release.files.map((path, i) => ({ path, sizeBytes: 6, fileIdx: i * 2 })),
    }),
  })
  expect(res.status).toBe(200)
  const manifest = (await res.json()) as {
    files: Array<{ sourcePath: string; upload: { id: string; objectKey: string; parts: Array<{ url: string }> } }>
  }
  const sessions = release.files.map((path) => {
    const entry = manifest.files.find((file) => file.sourcePath === path)
    if (!entry) throw new Error(`manifest left out ${path}`)
    return entry.upload
  })
  for (const session of sessions) {
    const part = await fetch(session.parts[0].url, { method: 'PUT', body: 'abcdef' })
    const completion = await apiFetch(`/api/downloads/${download.id}/uploads/${session.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
    })
    expect(completion.status).toBe(201)
  }
  return { downloadId: download.id, objectKeys: sessions.map((session) => session.objectKey) }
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

async function queryIndex(cookie: string, query: string) {
  const res = await apiFetch(`/api/media-files?${query}`, { cookie })
  expect(res.status).toBe(200)
  return ((await res.json()) as { items: MediaFile[] }).items
}

describe('media index', () => {
  it('indexes the films and season-pack episodes an Airtrove downloader archives [spec: library/archived-media-indexed]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    await archiveRelease(instance, {
      mediaKey: 'tmdb:movie:550',
      title: 'Fight.Club.1999.2160p.UHD.BluRay.REMUX',
      infoHash: MOVIE_HASH,
      files: ['Fight Club (1999).mkv'],
    })
    const series = await archiveRelease(instance, {
      mediaKey: 'tmdb:tv:1399',
      title: 'Game.of.Thrones.S01.1080p.WEB-DL',
      infoHash: SERIES_HASH,
      files: ['Game of Thrones - S01E01.mkv', 'Game of Thrones - S01E02.mkv'],
    })
    const { cookie } = instance.admin

    const byTmdb = await queryIndex(cookie, 'tmdbId=550&mediaType=movie')
    expect(byTmdb).toEqual([
      expect.objectContaining({
        tmdbId: 550,
        imdbId: 'tt0137523',
        mediaType: 'movie',
        seasonNumber: null,
        episodeNumber: null,
        storageId: instance.storage.id,
        objectKey: 'library/Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999).mkv',
        fileName: 'Fight Club (1999).mkv',
        sizeBytes: 6,
        quality: { resolution: '2160p', source: 'remux' },
      }),
    ])
    expect(await queryIndex(cookie, 'imdbId=tt0137523')).toEqual(byTmdb)

    const episodeTwo = await queryIndex(cookie, 'imdbId=tt0944947&seasonNumber=1&episodeNumber=2')
    expect(episodeTwo).toEqual([
      expect.objectContaining({
        tmdbId: 1399,
        imdbId: 'tt0944947',
        mediaType: 'series',
        seasonNumber: 1,
        episodeNumber: 2,
        storageId: instance.storage.id,
        objectKey: series.objectKeys[1],
        fileName: 'Game of Thrones (2011) - S01E02.mkv',
        quality: { resolution: '1080p', source: 'webdl' },
      }),
    ])
    const episodeOne = await queryIndex(cookie, 'tmdbId=1399&mediaType=series&seasonNumber=1&episodeNumber=1')
    expect(episodeOne.map((file) => file.objectKey)).toEqual([series.objectKeys[0]])
    expect(await queryIndex(cookie, 'tmdbId=1399&mediaType=movie')).toEqual([])
    instance.ws.close(1000, 'done')
  })

  it('backfills downloads archived before the index existed and refuses the index to regular users', async () => {
    const { tmdbRequests } = stubUpstreams()
    const instance = await configureInstance()
    const movie = await archiveRelease(instance, {
      mediaKey: 'tmdb:movie:550',
      title: 'Fight.Club.1999.1080p.BluRay',
      infoHash: MOVIE_HASH,
      files: ['Fight Club (1999).mkv'],
    })
    await env.DB.prepare('DELETE FROM jf_media_files WHERE remote_path = ?').bind(movie.objectKeys[0]).run()
    expect(await queryIndex(instance.admin.cookie, 'tmdbId=550&mediaType=movie')).toEqual([])
    tmdbRequests.length = 0
    const unfiled = await (createDeps(testEnv).downloadUploadsRepo?.listUnfiled(Date.now(), 30) ?? [])
    expect(unfiled).toHaveLength(1)

    expect(await refileUnfiledUploads(createDeps(testEnv))).toEqual({ published: 1 })
    expect(tmdbRequests).toEqual([])
    expect(await queryIndex(instance.admin.cookie, 'tmdbId=550&mediaType=movie')).toEqual([
      expect.objectContaining({
        imdbId: 'tt0137523',
        objectKey: movie.objectKeys[0],
        quality: { resolution: '1080p', source: 'bluray' },
      }),
    ])
    expect(await refileUnfiledUploads(createDeps(testEnv))).toEqual({ published: 0 })
    const files = async () =>
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM jf_media_files WHERE remote_path = ?')
          .bind(movie.objectKeys[0])
          .first<{ n: number }>()
      )?.n
    expect(await files()).toBe(1)
    const deps = createDeps(testEnv)
    await deps.events.publish(downloadArchivedOf(unfiled[0]))
    await deps.events.publish(downloadArchivedOf(unfiled[0]))
    expect(await files()).toBe(1)
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE kind = 'event_delivery'`).first('n')).toBe(0)

    const user = await signIn('index-user', 'user')
    const forbidden = await apiFetch('/api/media-files?imdbId=tt0137523', { cookie: user.cookie })
    expect(forbidden.status).toBe(403)
    const invalid = await apiFetch('/api/media-files?tmdbId=550', { cookie: instance.admin.cookie })
    expect(invalid.status).toBe(422)
    instance.ws.close(1000, 'done')
  })
})
