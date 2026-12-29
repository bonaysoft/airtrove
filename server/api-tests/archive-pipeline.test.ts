import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import type { LeftOutFile } from '@shared/types/acquisition'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { sessionCookie, sessionInsert } from './sessions'
import { createAuthedUser } from './storage-node'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.archive-pipeline.test'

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

function stubUpstreams(film: { runtime?: number } = {}) {
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') {
      if (url.pathname.includes('/genre/')) return Response.json({ genres: [] })
      if (url.pathname === '/3/movie/550')
        return Response.json({ id: 550, title: 'Fight Club', release_date: '1999-10-15', ...film })
      if (url.pathname === '/3/tv/1399')
        return Response.json({ id: 1399, name: 'Game of Thrones', first_air_date: '2011-04-17' })
      return new Response('not found', { status: 404 })
    }
    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
    if (request.method === 'HEAD') return new Response(null, { status: 200 })
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>up-${crypto.randomUUID()}</UploadId></InitiateMultipartUploadResult>`,
      )
    }
    if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
      return new Response(null, { headers: { ETag: `"part-${url.searchParams.get('partNumber')}"` } })
    }
    if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      return new Response(
        '<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>',
      )
    }
    return new Response('Unhandled mock S3 route', { status: 404 })
  })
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
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 'admin', 0, ?, ?)`,
    ).bind(userId, 'archive-admin', `archive-${userId}@app.test`, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  const cookie = await sessionCookie(token)
  const source = await apiFetch('/api/media-sources', {
    method: 'POST',
    cookie,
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
  const storage = (await (
    await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Archive S3',
        kind: 's3',
        endpoint: MOCK_S3_ORIGIN,
        bucket: 'media',
        prefix: 'library',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_ARCHIVE', secretAccessKey: 'SECRET_ARCHIVE' },
      }),
    })
  ).json()) as { id: string }
  const downloader = (await (
    await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
    })
  ).json()) as { id: string }
  const wsRes = await connectNode(apiFetch, cookie, downloader.id)
  const ws = wsRes.webSocket as WebSocket
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  await welcome
  return { userId, cookie, storage, downloader, ws }
}

type Instance = Awaited<ReturnType<typeof configureInstance>>
type ManifestFile = { sourcePath: string; upload: { id: string; objectKey: string; parts: Array<{ url: string }> } }

async function finishRelease(
  instance: Instance,
  release: { mediaKey: string; title: string; files: Array<{ path: string; sizeBytes: number; durationMs?: number }> },
) {
  const infoHash = Array.from(crypto.getRandomValues(new Uint8Array(20)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const { resourceRef } = await issueTorrentResourceRef(RESOURCE_REF_SECRET, instance.userId, release.mediaKey, {
    id: `item-${infoHash}`,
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
    magnetUrl: `magnet:?xt=urn:btih:${infoHash}`,
    infoUrl: null,
    infoHash,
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
    cookie: instance.cookie,
    headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
    body: JSON.stringify({ resourceRef, downloaderId: instance.downloader.id, storageId: instance.storage.id }),
  })
  expect(created.status).toBe(201)
  const { id } = (await created.json()) as { id: string }
  const auth = { Authorization: `Bearer ${(JSON.parse(await assigned) as { uploadToken: string }).uploadToken}` }
  const response = await apiFetch(`/api/downloads/${id}/manifest`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ files: release.files.map((file, fileIdx) => ({ ...file, fileIdx })) }),
  })
  const body = (await response.json()) as { files: ManifestFile[] } & { type?: string; leftOutFiles?: LeftOutFile[] }
  if (response.status === 200) {
    for (const { upload } of body.files) {
      const part = await fetch(upload.parts[0]!.url, { method: 'PUT', body: 'abcdef' })
      const completion = await apiFetch(`/api/downloads/${id}/uploads/${upload.id}/completion`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
      })
      expect(completion.status).toBe(201)
    }
  }
  const download = (await (await apiFetch(`/api/downloads/${id}`, { cookie: instance.cookie })).json()) as {
    id: string
    status: string
    leftOutFiles: LeftOutFile[]
  }
  return {
    status: response.status,
    body,
    stored: response.status === 200 ? body.files.map(({ upload }) => upload.objectKey) : [],
    download,
  }
}

describe('archive pipeline', () => {
  it('stores only the film, lists the other videos as left out, stores each part, and refuses another film [spec: downloads/tasks/archive/film-main-feature]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const root = 'Fight.Club.1999.1080p.BluRay'

    const release = await finishRelease(instance, {
      mediaKey: 'tmdb:movie:550',
      title: root,
      files: [
        { path: `${root}/${root}.mkv`, sizeBytes: 900 },
        { path: `${root}/Fight.Club.Featurette.Making.Of.mkv`, sizeBytes: 90 },
        { path: `${root}/Mr.Robot.S01E01.mkv`, sizeBytes: 300 },
      ],
    })
    expect(release.stored).toEqual(['library/Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999).mkv'])
    expect(release.download.status).toBe('completed')
    expect(release.download.leftOutFiles).toEqual([
      { path: `${root}/Mr.Robot.S01E01.mkv`, reason: 'episode-in-film' },
      { path: `${root}/Fight.Club.Featurette.Making.Of.mkv`, reason: 'extra-video' },
    ])

    const parts = await finishRelease(instance, {
      mediaKey: 'tmdb:movie:550',
      title: 'Fight.Club.1999.DVDRip.2CD',
      files: [
        { path: 'Fight.Club.1999.DVDRip.2CD/Fight.Club.1999.CD1.avi', sizeBytes: 700 },
        { path: 'Fight.Club.1999.DVDRip.2CD/Fight.Club.1999.CD2.avi', sizeBytes: 690 },
      ],
    })
    expect(parts.stored).toEqual([
      'library/Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999) - pt1.avi',
      'library/Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999) - pt2.avi',
    ])
    expect(parts.download).toMatchObject({ status: 'completed', leftOutFiles: [] })

    const another = await finishRelease(instance, {
      mediaKey: 'tmdb:movie:550',
      title: 'Se7en.1995.1080p',
      files: [{ path: 'Se7en.1995.1080p/Se7en.1995.1080p.mkv', sizeBytes: 900 }],
    })
    const refused = [{ path: 'Se7en.1995.1080p/Se7en.1995.1080p.mkv', reason: 'names-another-work' }]
    expect(another.status).toBe(409)
    expect(another.body).toMatchObject({ type: 'https://app.test/problems/no-matching-files', leftOutFiles: refused })
    expect(another.download.leftOutFiles).toEqual(refused)
    const member = await createAuthedUser('short-film-member', 'user')
    const accepted = await apiFetch('/api/downloads/another-download/retries', {
      cookie: member.cookie,
      method: 'POST',
      body: JSON.stringify({ acceptsShortFilm: true }),
    })
    expect(accepted.status).toBe(403)
    instance.ws.close(1000, 'done')
  })

  it('remembers a fake film for every request, until an administrator stores it anyway [spec: indexing/releases/fake-release-passed-over]', async () => {
    stubUpstreams({ runtime: 139 })
    const instance = await configureInstance()
    const { releaseRefusalsRepo } = createDeps(env)
    const refusals = (mediaKey: string) => releaseRefusalsRepo.listFor({ mediaKey, requestId: null }, Date.now())
    const title = 'Fight.Club.1999.2160p.WEB-FAKE'
    const release = await finishRelease(instance, {
      mediaKey: 'tmdb:movie:550',
      title,
      files: [{ path: `${title}/${title}.mkv`, sizeBytes: 900, durationMs: 24 * 60_000 }],
    })
    expect(release.status).toBe(409)
    expect(await refusals('tmdb:movie:550')).toEqual([
      expect.objectContaining({
        releaseKey: expect.stringMatching(/^[0-9a-f]{40}$/u),
        reason: 'far-shorter-than-film',
        fake: { fileMinutes: 24, filmMinutes: 139 },
        expiresAt: null,
      }),
    ])
    expect(await refusals('tmdb:movie:551')).toEqual([])

    const again = await apiFetch(`/api/downloads/${release.download.id}/retries`, {
      cookie: instance.cookie,
      method: 'POST',
      body: JSON.stringify({ acceptsShortFilm: true }),
    })
    expect(again.status).toBe(201)
    expect(await refusals('tmdb:movie:550')).toEqual([])
    instance.ws.close(1000, 'done')
  })

  it('stores the numbered episodes, lists the unnumbered video as left out, and stores an anime episode by its absolute number [spec: downloads/tasks/archive/episodes-need-numbers]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const root = 'Game.of.Thrones.S01.1080p.WEB-DL'

    const pack = await finishRelease(instance, {
      mediaKey: 'tmdb:tv:1399',
      title: root,
      files: [
        { path: `${root}/Game.of.Thrones.S01E01.mkv`, sizeBytes: 500 },
        { path: `${root}/Game.of.Thrones.S01E02.mkv`, sizeBytes: 500 },
        { path: `${root}/Game.of.Thrones.Inside.The.Episode.mkv`, sizeBytes: 50 },
      ],
    })
    expect(pack.stored).toEqual([
      'library/Series/Game of Thrones (2011) [tmdbid-1399]/Season 01/Game of Thrones (2011) - S01E01.mkv',
      'library/Series/Game of Thrones (2011) [tmdbid-1399]/Season 01/Game of Thrones (2011) - S01E02.mkv',
    ])
    expect(pack.download).toMatchObject({
      status: 'completed',
      leftOutFiles: [{ path: `${root}/Game.of.Thrones.Inside.The.Episode.mkv`, reason: 'no-episode-number' }],
    })

    const anime = await finishRelease(instance, {
      mediaKey: 'tmdb:tv:1399',
      title: '[SubsPlease] Game of Thrones - 05 (1080p)',
      files: [{ path: '[SubsPlease] Game of Thrones - 05 (1080p).mkv', sizeBytes: 500 }],
    })
    expect(anime.stored).toEqual([
      'library/Series/Game of Thrones (2011) [tmdbid-1399]/[SubsPlease] Game of Thrones - 05 (1080p).mkv',
    ])
    expect(anime.download).toMatchObject({ status: 'completed', leftOutFiles: [] })
    instance.ws.close(1000, 'done')
  })
})
