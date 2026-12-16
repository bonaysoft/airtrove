import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps, resolveRuntimeEnv } from '@server/composition'
import { jobHandlers } from '@server/job-handlers'
import { refileUnfiledUploads, sourceSongFilingKey } from '@server/modules/acquisition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import { heldAlbumKeys, PROVIDERS, refreshLibraryMetadata } from '@server/modules/library'
import { encryptConnectorPayload, latestJob, runJob } from '@server/modules/platform'
import worker from '@server/worker'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import type { LibraryAlbum, LibraryAlbumDetails, LibraryArtist, LibraryTrack } from '@shared/types/library'
import type { FavoriteSong } from '@shared/types/shelf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { albumAnswer, artistAnswer, identity, mb, songAnswer } from './airmeta-answers'
import { fileObject } from './library-fixtures'
import { connectNode } from './node-session'
import { describeRequests } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'

const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.music-index.test'
const ALBUM_HASH = '3333333333333333333333333333333333333333'
const RELEASE_GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const RELEASE = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29'
const ARTIST = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const ALBUM_ID = mb(RELEASE_GROUP)
const ARTIST_ID = mb(ARTIST)
const ARTIST_PHOTO = 'https://cdn.deezer.test/radiohead.jpg'
const ALBUM_KEY = `airmeta:album:${ALBUM_ID}`
const PARANOID_RECORDING = 'a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a11'
const PARANOID_SONG = mb(PARANOID_RECORDING)
const PARANOID_KEY = `airmeta:song:${PARANOID_SONG}`

const directSearchJobs: Array<{ type: string; requestId: string; directSong: true }> = []

const testEnv = {
  ...env,
  MUSIC_INDEX_URL: 'https://index.test',
  MUSIC_INDEX_KEY: 'test-key',
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
  JOBS: {
    ...env.JOBS,
    async send(message: { type?: string; requestId?: string; directSong?: boolean }, options?: QueueSendOptions) {
      if (message.type === 'request_fulfilment') {
        if (message.directSong && message.requestId)
          directSearchJobs.push({ type: message.type, requestId: message.requestId, directSong: true })
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }
      }
      return env.JOBS.send(message, options)
    },
  },
}

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }, runtime = testEnv) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers, redirect: 'manual' }), runtime)
}

async function signIn(label: string, role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, label, `${label}-${userId}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

const okComputer = {
  id: RELEASE,
  title: 'OK Computer',
  date: '1997-05-21',
  status: 'Official',
  'artist-credit': [{ name: 'Radiohead', joinphrase: '', artist: { id: ARTIST, name: 'Radiohead' } }],
  'release-group': {
    id: RELEASE_GROUP,
    title: 'OK Computer',
    'primary-type': 'Album',
    'first-release-date': '1997-05-21',
  },
  media: [
    {
      position: 1,
      format: 'CD',
      'track-count': 3,
      tracks: [
        { position: 1, number: '1', title: 'Airbag', length: 284000, recording: { id: crypto.randomUUID() } },
        {
          position: 2,
          number: '2',
          title: 'Paranoid Android',
          length: 383000,
          recording: { id: PARANOID_RECORDING },
        },
        {
          position: 3,
          number: '3',
          title: 'Exit Music (For a Film)',
          length: 264000,
          recording: { id: crypto.randomUUID() },
        },
      ],
    },
  ],
}

const composedAlbum = {
  ...albumAnswer({
    id: ALBUM_ID,
    title: okComputer.title,
    artist: { id: ARTIST_ID, name: 'Radiohead' },
    firstReleaseDate: okComputer.date,
    genres: ['alternative rock', 'art rock'],
    release: { mbid: RELEASE, date: okComputer.date },
    tracks: okComputer.media[0].tracks.map(({ position, title, recording, length }) => ({
      position,
      title,
      song: mb(recording.id),
      length,
    })),
  }),
  fallbackImageUrl: `https://coverartarchive.org/release-group/${RELEASE_GROUP}/front`,
}

function stubUpstreams(songIdentity?: () => Response, resolveTrack?: () => Response) {
  const musicbrainzRequests: string[] = []
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === `/api/music/albums/${ALBUM_ID}`) {
      musicbrainzRequests.push(url.pathname)
      return Response.json(composedAlbum)
    }
    if (url.pathname === `/api/music/artists/${ARTIST_ID}`)
      return Response.json(artistAnswer(ARTIST_ID, 'Radiohead', { imageUrl: ARTIST_PHOTO }))
    if (url.pathname.endsWith('/api/mirrors/providers')) return new Response('down', { status: 503 })
    if (url.pathname === '/api/lookup/id-mappings/netease/track/501' && songIdentity) return songIdentity()
    if (url.pathname === '/v1/sources')
      return Response.json({
        sources: [
          {
            id: 'netease',
            name: 'NetEase',
            connected: true,
            profile: { externalAccountId: 'account-1', displayName: 'Instance source', avatarUrl: null },
          },
        ],
      })
    if (url.pathname === '/v1/netease/resolve' && resolveTrack) return resolveTrack()
    if (url.pathname === '/api/lookup/batch-reads') {
      const { requests } = (await request.json()) as { requests: Array<{ path: string }> }
      return Response.json(
        {
          responses: requests.map(({ path }) => {
            const asked = new URL(path, url.origin)
            const paranoid = asked.searchParams.get('title') === 'Paranoid Android'
            return {
              status: 200,
              body: { airmeta: paranoid ? { song: PARANOID_SONG, album: ALBUM_ID, artist: ARTIST_ID } : null },
            }
          }),
        },
        { status: 201 },
      )
    }

    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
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
    if (request.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': '6' } })
    return new Response('Unhandled mock S3 route', { status: 404 })
  })
  return { musicbrainzRequests }
}

function nextWsMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 10_000)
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

async function configureStorage() {
  const admin = await signIn('music-admin', 'admin')
  const storageRes = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Music S3',
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media',
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_MUSIC', secretAccessKey: 'SECRET_MUSIC' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  return { admin, storage }
}

async function configureInstance() {
  const { admin, storage } = await configureStorage()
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

async function archiveAlbum(
  instance: Awaited<ReturnType<typeof configureInstance>>,
  files: string[],
  lookups: string[] = [],
) {
  const member = await signIn('music-requester', 'user')
  const asked = await apiFetch('/api/requests', {
    method: 'POST',
    cookie: member.cookie,
    body: JSON.stringify({ mediaKey: ALBUM_KEY }),
  })
  expect(asked.status).toBe(201)
  const request = (await asked.json()) as { id: string }
  await describeRequests(testEnv)
  const { cookie } = instance.admin
  expect((await apiFetch(`/api/requests/${request.id}/approval`, { method: 'PUT', cookie })).status).toBe(200)
  const assigned = nextWsMessage(instance.ws)
  const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, instance.admin.userId, ALBUM_KEY, {
    title: 'Radiohead - OK Computer (1997) [FLAC]',
    magnetUrl: `magnet:?xt=urn:btih:${ALBUM_HASH}`,
    downloadTarget: 'music',
  } as IndexerSearchItem)
  const picked = await apiFetch('/api/downloads', {
    method: 'POST',
    cookie,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ resourceRef: ref.resourceRef, storageId: instance.storage.id, requestId: request.id }),
  })
  expect(picked.status).toBe(201)
  const assignment = JSON.parse(await assigned) as { downloadId: string; uploadToken: string }
  const downloadId = assignment.downloadId
  instance.ws.send(JSON.stringify({ type: 'task.metadata', downloadId, infoHash: ALBUM_HASH, totalBytes: 12 }))
  const auth = { Authorization: `Bearer ${assignment.uploadToken}` }
  const res = await apiFetch(`/api/downloads/${downloadId}/manifest`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ files: files.map((path, i) => ({ path, sizeBytes: 6, fileIdx: i })) }),
  })
  expect(res.status).toBe(200)
  const manifest = (await res.json()) as {
    files: Array<{ sourcePath: string; upload: { id: string; objectKey: string; parts: Array<{ url: string }> } }>
  }
  const lookupsBefore = lookups.length
  for (const { upload } of manifest.files) {
    const part = await fetch(upload.parts[0].url, { method: 'PUT', body: 'abcdef' })
    const completion = await apiFetch(`/api/downloads/${downloadId}/uploads/${upload.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
    })
    expect(completion.status).toBe(201)
  }
  return {
    member,
    requestId: request.id,
    downloadId,
    objectKeys: manifest.files.map((file) => file.upload.objectKey),
    archiveLookups: lookups.slice(lookupsBefore),
  }
}

async function unfile(objectKeys: string[]) {
  for (const key of objectKeys) await env.DB.prepare('DELETE FROM jf_media_files WHERE remote_path = ?').bind(key).run()
}

async function read<T>(cookie: string, path: string): Promise<T> {
  const res = await apiFetch(path, { cookie })
  expect(res.status).toBe(200)
  return (await res.json()) as T
}

describe('music library', { timeout: 30_000 }, () => {
  it('groups provider ids by entity without changing the catalog address [spec: music/discover/external-ids]', async () => {
    const { cookie } = await signIn('music-external-ids', 'user')
    const artist = { id: ARTIST_ID, name: 'Radiohead' }
    const group = { source: 'musicbrainz', type: 'release-group', id: RELEASE_GROUP }
    const platform = { source: 'netease', type: 'album', id: '1234' }
    const recording = { source: 'musicbrainz', type: 'recording', id: PARANOID_RECORDING }
    const credit = { source: 'musicbrainz', type: 'artist', id: ARTIST }
    const song = '019ff41a-7da6-708f-8b05-44d4d0373686'
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      if (pathname === `/api/music/albums/${ALBUM_ID}`)
        return Response.json({
          ...composedAlbum,
          identity: { ...identity(ALBUM_ID), externalIds: [platform, group] },
        })
      if (pathname === `/api/music/artists/${ARTIST_ID}`) return Response.json(artistAnswer(ARTIST_ID, artist.name))
      if (pathname === `/api/music/artists/${ARTIST_ID}/albums`)
        return Response.json({
          requestedId: ARTIST_ID,
          artist: { airmetaId: ARTIST_ID, name: artist.name, imageUrl: null, deezerId: null },
          items: [],
        })
      if (pathname === `/api/music/recordings/${song}`)
        return Response.json(songAnswer({ id: song, title: 'Unmatched', artist }))
      return new Response(null, { status: 404 })
    })
    const album = await read(cookie, `/api/catalog/albums/${ALBUM_KEY}`)
    expect(album).toMatchObject({
      mediaKey: ALBUM_KEY,
      externalIds: [group, platform],
      artists: [{ externalIds: [credit] }],
      preferredEdition: {
        externalIds: [group, platform],
        discs: [{ tracks: expect.arrayContaining([expect.objectContaining({ externalIds: [recording] })]) }],
      },
    })
    const musician = await read(cookie, `/api/catalog/artists/airmeta:artist:${ARTIST_ID}`)
    expect(musician).toMatchObject({ id: ARTIST_ID, externalIds: [credit] })
    const track = await read(cookie, `/api/catalog/recordings/airmeta:song:${song}`)
    expect(track).toMatchObject({ mediaKey: `airmeta:song:${song}`, externalIds: [], artists: [{ externalIds: [] }] })
    expect(JSON.stringify([album, musician, track])).not.toMatch(/"musicbrainz\w*":/)
  })

  it('requests the same track through its old link and its AirMeta id [spec: music/discover/airmeta-identity]', async () => {
    const { cookie } = await signIn('song-alias', 'user')
    const song = '019ff41a-7da6-708f-8b05-44d4d0373681'
    const album = '019ff41a-7da6-708f-8b05-44d4d0373682'
    const artist = { id: '019ff41a-7da6-708f-8b05-44d4d0373683', name: 'Radiohead' }
    const title = 'Paranoid Android'
    const mediaKey = `airmeta:song:${song}`
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      const id = pathname.split('/').at(-1)!
      if (pathname === `/api/music/recordings/${id}` && [song, PARANOID_SONG].includes(id)) {
        return Response.json({
          ...songAnswer({ id: song, title, artist, album: { id: album, title: 'OK Computer' } }),
          identity: identity(song, [PARANOID_SONG]),
          recording: PARANOID_RECORDING,
        })
      }
      if (pathname === `/api/music/albums/${album}`)
        return Response.json(
          albumAnswer({
            id: album,
            title: 'OK Computer',
            artist,
            releaseGroup: RELEASE_GROUP,
            release: { mbid: RELEASE },
            tracks: [{ position: 2, song, recording: PARANOID_RECORDING, title }],
          }),
        )
      return new Response(null, { status: 404 })
    })
    for (const key of [PARANOID_KEY, mediaKey]) {
      expect(await read(cookie, `/api/catalog/recordings/${encodeURIComponent(key)}`)).toMatchObject({
        mediaKey,
        externalIds: [{ source: 'musicbrainz', type: 'recording', id: PARANOID_RECORDING }],
        idAliases: [PARANOID_SONG],
      })
    }
    const ask = (key: string) =>
      apiFetch('/api/requests', { method: 'POST', cookie, body: JSON.stringify({ mediaKey: key }) })
    const response = await ask(PARANOID_KEY)
    expect(response.status).toBe(201)
    const { id } = (await response.json()) as { id: string }
    await describeRequests(testEnv)
    expect(await read(cookie, `/api/requests/${id}`)).toMatchObject({ mediaKey })
    expect((await ask(mediaKey)).status).toBe(409)
    const ids = await env.DB.prepare(
      'SELECT provider, external_id FROM jf_media_item_external_ids WHERE deleted_at IS NULL',
    ).all()
    expect(ids.results).toEqual(
      expect.arrayContaining([
        { provider: PROVIDERS.airmetaSong, external_id: song },
        { provider: PROVIDERS.airmetaAlbum, external_id: album },
        { provider: PROVIDERS.airmetaArtist, external_id: artist.id },
        { provider: PROVIDERS.musicbrainzRecording, external_id: PARANOID_RECORDING },
      ]),
    )
    expect(ids.results).not.toContainEqual(expect.objectContaining({ external_id: PARANOID_SONG }))
  })

  it('reads a migrated file by its old song link and keeps its place on the shelf [spec: music/discover/airmeta-identity]', async () => {
    stubUpstreams()
    const {
      storage,
      admin: { cookie, userId },
    } = await configureStorage()
    const deps = createDeps(testEnv)
    const id = '019ff41a-7da6-708f-8b05-44d4d0373687'
    const mediaKey = `airmeta:song:${id}`
    const file = await fileObject(
      {
        collection: 'music',
        mediaInfo: {},
        items: [
          {
            key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: id },
            externalIds: [{ provider: 'legacy-airmeta-standalone-song', externalId: PARANOID_SONG }],
            card: { title: 'Paranoid Android' },
          },
        ],
      },
      { storageId: storage.id, objectKey: 'library/Music/Paranoid Android.flac' },
    )
    await deps.memberStateRepo.setFavorite(userId, file.itemId, Date.now(), Date.now())
    const list = await deps.playlistsRepo.create({ ownerUserId: userId, name: 'Songs', itemIds: [file.itemId] })
    expect(await read(cookie, `/api/music-library/tracks?songKeys=${PARANOID_KEY}`)).toMatchObject({
      items: [{ id: file.id, songKey: mediaKey }],
    })
    expect(await deps.songsRepo.findByMediaKey(PARANOID_KEY)).toMatchObject({ id: file.itemId, mediaKey })
    expect(await read(cookie, '/api/library/music/favorites')).toMatchObject({ items: [{ mediaKey }] })
    expect(await read(cookie, `/api/playlists/${list.id}`)).toMatchObject({ entries: [{ mediaKey }] })
  })

  it('plays a standalone recording without holding its tagged album [spec: library/standalone-recording]', async () => {
    stubUpstreams()
    const {
      admin: { cookie },
      storage,
    } = await configureStorage()
    const songKey = PARANOID_KEY
    const file = await fileObject(
      {
        collection: 'music',
        mediaInfo: { originalAlbum: 'OK Computer', durationMs: 383000 },
        items: [
          {
            key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: PARANOID_SONG },
            card: { title: 'Paranoid Android', details: { creators: ['Radiohead'] } },
          },
        ],
      },
      { storageId: storage.id, objectKey: 'library/Music/Paranoid Android.flac' },
    )
    const song = {
      id: file.id,
      title: 'Paranoid Android',
      artist: 'Radiohead',
      songKey,
      albumKey: null,
      albumTitle: 'OK Computer',
      streamUrl: `https://app.test/api/music-library/tracks/${file.id}/stream`,
    }
    expect(await read(cookie, '/api/music-library/tracks')).toMatchObject({
      items: [song],
      pagination: { totalItems: 1 },
    })
    const keys = [songKey, ...Array.from({ length: 99 }, () => `airmeta:song:${mb(crypto.randomUUID())}`)]
    expect(await read(cookie, `/api/music-library/tracks?songKeys=${keys.join(',')}`)).toMatchObject({
      items: [song],
      pagination: { totalItems: 1 },
    })
    expect(await read(cookie, `/api/music-library/tracks?songKeys=airmeta:album:${PARANOID_SONG}`)).toMatchObject({
      items: [],
      pagination: { totalItems: 0 },
    })
    expect(await read(cookie, `/api/music-library/page-states/${songKey}`)).toMatchObject({
      tracks: [song],
      heldAlbum: null,
    })
    const stream = await apiFetch(new URL(song.streamUrl).pathname, { cookie })
    expect(stream.status).toBe(302)
    expect(stream.headers.get('location')).toContain('/library/Music/Paranoid%20Android.flac')
    expect(await read(cookie, '/api/music-library/albums')).toMatchObject({
      items: [],
      genres: [],
      pagination: { totalItems: 0 },
    })
    const second = await fileObject(
      {
        collection: 'music',
        mediaInfo: { originalAlbum: 'Second', durationMs: 384000 },
        items: [{ key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: PARANOID_SONG } }],
      },
      { storageId: storage.id, objectKey: 'library/Music/Second/Paranoid Android.flac' },
    )
    expect(await read(cookie, '/api/music-library/tracks')).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: file.id, albumTitle: 'OK Computer', durationMs: 383000 }),
        expect.objectContaining({ id: second.id, albumTitle: 'Second', durationMs: 384000 }),
      ]),
    })
    expect(await heldAlbumKeys(createDeps(testEnv), [ALBUM_KEY])).toEqual(new Set())
  })

  it('serves the lyrics of a song the library holds and keeps them [spec: music/lyrics/served]', async () => {
    stubUpstreams()
    const upstream = globalThis.fetch
    const lyricReads: string[] = []
    const silent = crypto.randomUUID()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const asked = url.pathname.match(/^\/api\/music\/recordings\/([^/]+)\/lyrics$/)
      if (!asked) return upstream(input, init)
      lyricReads.push(asked[1] as string)
      if (asked[1] === mb(silent)) return new Response(null, { status: 404 })
      return Response.json({
        source: 'netease',
        sourceId: '287057',
        synced: true,
        text: '[00:01.00]Please could you stop the noise',
        checkedAt: new Date().toISOString(),
      })
    })
    const {
      admin: { cookie },
      storage,
    } = await configureStorage()
    const song = (recording: string, name: string) =>
      fileObject(
        {
          collection: 'music',
          mediaInfo: { durationMs: 383000 },
          items: [
            {
              key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: mb(recording) },
              card: { title: name, details: { creators: ['Radiohead'] } },
            },
          ],
        },
        { storageId: storage.id, objectKey: `library/Music/${name}.flac` },
      )
    const paranoid = await song(PARANOID_RECORDING, 'Paranoid Android')
    const quiet = await song(silent, 'Quiet')
    const lyrics = { source: 'netease', synced: true, text: '[00:01.00]Please could you stop the noise' }
    for (let read = 0; read < 2; read++) {
      const answer = await apiFetch(`/api/music-library/tracks/${paranoid.id}/lyrics`, { cookie })
      expect(answer.status).toBe(200)
      expect(await answer.json()).toEqual(lyrics)
    }
    for (let read = 0; read < 2; read++) {
      const answer = await apiFetch(`/api/music-library/tracks/${quiet.id}/lyrics`, { cookie })
      expect(answer.status).toBe(404)
    }
    expect(lyricReads).toEqual([PARANOID_SONG, mb(silent)])
    await createDeps(testEnv).trackLyricsRepo.forgetBeside(storage.id, ['library/music/paranoid android'], Date.now())
    expect((await apiFetch(`/api/music-library/tracks/${paranoid.id}/lyrics`, { cookie })).status).toBe(200)
    expect(lyricReads).toEqual([PARANOID_SONG, mb(silent), PARANOID_SONG])
    expect((await apiFetch(`/api/music-library/tracks/${'0'.repeat(32)}/lyrics`, { cookie })).status).toBe(404)
    expect((await apiFetch(`/api/music-library/tracks/nope/lyrics`, { cookie })).status).toBe(404)
    expect((await apiFetch(`/api/music-library/tracks/${paranoid.id}/lyrics`)).status).toBe(401)
  })

  it('requests an album the library does not hold by reading its details once [spec: requests/reads-work-once]', async () => {
    const { musicbrainzRequests } = stubUpstreams()
    const member = await signIn('music-requester', 'user')
    const asked = await apiFetch('/api/requests', {
      method: 'POST',
      cookie: member.cookie,
      body: JSON.stringify({ mediaKey: ALBUM_KEY }),
    })
    expect(asked.status).toBe(201)
    await describeRequests(testEnv)
    expect(musicbrainzRequests).toEqual([`/api/music/albums/${ALBUM_ID}`])
    const states = await read<{ items: Array<{ mediaKey: string; savedAt: string | null }> }>(
      member.cookie,
      '/api/library/states',
    )
    expect(states.items).toEqual([expect.objectContaining({ mediaKey: ALBUM_KEY, savedAt: expect.any(String) })])
  })

  it('describes an album once its tracks can be read [spec: music/get/album-request-retry]', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(() =>
          Response.json({
            ...composedAlbum,
            preferredRelease: null,
            editions: [],
            discs: [],
            tracks: [],
            degraded: true,
          }),
        )
        .mockImplementation(() => Response.json(composedAlbum)),
    )
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const member = await signIn('music-requester', 'user')
    const response = await apiFetch('/api/requests', {
      method: 'POST',
      cookie: member.cookie,
      body: JSON.stringify({ mediaKey: ALBUM_KEY }),
    })
    expect(response.status).toBe(201)
    const { id } = (await response.json()) as { id: string }

    await describeRequests(testEnv)
    expect(await read(member.cookie, `/api/requests/${id}`)).toMatchObject({ title: '', status: 'pending' })
    await describeRequests(testEnv)
    expect(await read(member.cookie, `/api/requests/${id}`)).toMatchObject({ title: 'OK Computer', status: 'pending' })
  })

  it('retries missing portraits and legacy album covers daily [spec: music/library/retry-artwork]', async () => {
    stubUpstreams()
    const { member } = await archiveAlbum(await configureInstance(), [
      'Radiohead - OK Computer [FLAC]/01 - Airbag.flac',
    ])
    await env.DB.prepare(`UPDATE jf_media_items SET refreshed_at = ?, details = json_set(details, '$.posterPath',
      CASE WHEN type = 'MusicAlbum' THEN ? ELSE NULL END) WHERE type IN ('MusicArtist','MusicAlbum')`)
      .bind(Date.now() - 86_401_000, composedAlbum.fallbackImageUrl)
      .run()
    const cover = 'https://p1.music.126.net/new.jpg'
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname
      if (path === `/api/music/artists/${ARTIST_ID}`)
        return Response.json({
          ...artistAnswer(ARTIST_ID, 'Radiohead', { imageUrl: ARTIST_PHOTO }),
          imageSource: 'qqmusic',
        })
      if (path === `/api/music/albums/${ALBUM_ID}`)
        return Response.json({ ...composedAlbum, imageUrl: cover, coverSource: 'netease' })
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    const deps = createDeps(testEnv)
    await refreshLibraryMetadata(deps, '')
    expect(await read(member.cookie, '/api/music-library/artists')).toMatchObject({
      items: [{ coverUrl: ARTIST_PHOTO }],
    })
    expect(await read(member.cookie, '/api/music-library/albums')).toMatchObject({ items: [{ coverUrl: cover }] })
    fetch.mockClear()
    await refreshLibraryMetadata(deps, '')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('files an album download under Music and lists it by album, artist and song [spec: music/library/artist-shows-their-photo]', async () => {
    const { musicbrainzRequests } = stubUpstreams()
    const instance = await configureInstance()
    const album = await archiveAlbum(
      instance,
      [
        'Radiohead - OK Computer [FLAC]/01 - Airbag.flac',
        'Radiohead - OK Computer [FLAC]/02 - Paranoid Android.flac',
        'Radiohead - OK Computer [FLAC]/03 - Exit Music (For a Film).flac',
        'Radiohead - OK Computer [FLAC]/cover.jpg',
        'Radiohead - OK Computer [FLAC]/01. Nine Inch Nails - Intro.flac',
        'Radiohead - OK Computer [FLAC]/02 - Paranoid Android (Karaoke Version).flac',
      ],
      musicbrainzRequests,
    )
    expect(album.objectKeys).toEqual([
      'library/Music/Radiohead/OK Computer (1997)/01 - Airbag.flac',
      'library/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac',
      'library/Music/Radiohead/OK Computer (1997)/03 - Exit Music (For a Film).flac',
    ])
    expect(new Set(album.archiveLookups)).toEqual(new Set([`/api/music/albums/${ALBUM_ID}`]))

    await expect(
      fileObject(
        {
          collection: 'music',
          items: [{ key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: PARANOID_SONG } }],
        },
        { storageId: instance.storage.id, objectKey: album.objectKeys[1]! },
      ),
    ).rejects.toThrow('cannot replace an album track')
    const done = await read<{ status: string }>(album.member.cookie, `/api/requests/${album.requestId}`)
    expect(done.status).toBe('completed')

    const member = await signIn('music-member', 'user')
    const albums = await read<{ items: LibraryAlbum[] }>(member.cookie, '/api/music-library/albums')
    expect(albums.items).toEqual([
      expect.objectContaining({
        mediaKey: ALBUM_KEY,
        title: 'OK Computer',
        artist: 'Radiohead',
        artistKey: `airmeta:artist:${ARTIST_ID}`,
        releaseYear: '1997',
        genres: ['alternative rock', 'art rock'],
        trackCount: 3,
        durationMs: 284000 + 383000 + 264000,
        formats: ['flac'],
      }),
    ])
    const artists = await read<{ items: LibraryArtist[] }>(member.cookie, '/api/music-library/artists')
    expect(artists.items).toEqual([
      {
        artistKey: `airmeta:artist:${ARTIST_ID}`,
        name: 'Radiohead',
        albumCount: 1,
        trackCount: 3,
        coverUrl: null,
      },
    ])
    await refreshLibraryMetadata(createDeps(testEnv), '')
    const portrayed = await read<{ items: LibraryArtist[] }>(member.cookie, '/api/music-library/artists')
    expect(portrayed.items).toMatchObject([{ name: 'Radiohead', coverUrl: ARTIST_PHOTO }])
    const songs = await read<{ items: LibraryTrack[] }>(member.cookie, '/api/music-library/tracks')
    expect(new Set(songs.items.map((track) => track.coverUrl))).toEqual(new Set([albums.items[0]!.coverUrl]))
    expect(albums.items[0]!.coverUrl).toBeTruthy()
    expect(songs.items.map((track) => [track.trackNumber, track.title, track.format])).toEqual([
      [1, 'Airbag', 'flac'],
      [2, 'Paranoid Android', 'flac'],
      [3, 'Exit Music (For a Film)', 'flac'],
    ])
    expect(songs.items[1].songKey).toBe(PARANOID_KEY)

    const secondPage = await apiFetch('/api/music-library/tracks?page=2&pageSize=2', { cookie: member.cookie })
    expect(await secondPage.json()).toMatchObject({
      items: [{ title: 'Exit Music (For a Film)' }],
      pagination: { page: 2, pageSize: 2, totalItems: 3, totalPages: 2 },
    })
    expect(secondPage.headers.get('Link')).toContain('page=1&pageSize=2>; rel="prev"')
    expect(secondPage.headers.get('Link')).not.toContain('rel="next"')
    const liked = await read<{ items: LibraryTrack[] }>(
      member.cookie,
      `/api/music-library/tracks?songKeys=${encodeURIComponent(songs.items[1].songKey ?? '')}`,
    )
    expect(liked.items.map((track) => track.title)).toEqual(['Paranoid Android'])
    const otherGenre = await read<{ items: LibraryTrack[]; pagination: { totalItems: number } }>(
      member.cookie,
      '/api/music-library/tracks?genre=jazz',
    )
    expect(otherGenre).toMatchObject({ items: [], pagination: { totalItems: 0 } })
    const rockAlbums = await read<{ items: LibraryAlbum[]; genres: string[]; pagination: { totalItems: number } }>(
      member.cookie,
      `/api/music-library/albums?genre=${encodeURIComponent('art rock')}&orderBy=${encodeURIComponent('artist asc,releaseYear asc')}`,
    )
    expect(rockAlbums).toMatchObject({
      items: [{ mediaKey: ALBUM_KEY, trackCount: 3 }],
      genres: ['alternative rock', 'art rock'],
      pagination: { totalItems: 1 },
    })
    expect(await read(member.cookie, '/api/music-library/albums?genre=jazz&page=2')).toMatchObject({
      items: [],
      pagination: { page: 2, totalItems: 0, totalPages: 0 },
    })

    const details = await read<LibraryAlbumDetails>(
      member.cookie,
      `/api/music-library/albums/${encodeURIComponent(ALBUM_KEY)}`,
    )
    expect(details.tracks).toHaveLength(3)
    expect(details.tracks[0].streamUrl).toBe(`https://app.test/api/music-library/tracks/${details.tracks[0].id}/stream`)

    const stream = await apiFetch(`/api/music-library/tracks/${details.tracks[0].id}/stream`, { cookie: member.cookie })
    expect(stream.status).toBe(302)
    expect(stream.headers.get('location')).toContain(
      `${MOCK_S3_ORIGIN}/media/library/Music/Radiohead/OK%20Computer%20%281997%29/01%20-%20Airbag.flac`,
    )

    const missing = await apiFetch(`/api/music-library/albums/${encodeURIComponent(`airmeta:album:${ARTIST_ID}`)}`, {
      cookie: member.cookie,
    })
    expect(missing.status).toBe(404)
    const anonymous = await apiFetch('/api/music-library/albums')
    expect(anonymous.status).toBe(401)

    const otherAlbum = `airmeta:album:${ARTIST_ID}`
    expect([...(await heldAlbumKeys(createDeps(testEnv), [ALBUM_KEY, otherAlbum, `deezer:album:1`]))]).toEqual([
      ALBUM_KEY,
    ])
    instance.ws.close(1000, 'done')
  })

  it('backfills album files whose indexing failed when they were archived', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const album = await archiveAlbum(instance, ['OK Computer/02 Paranoid Android.mp3'])
    await unfile(album.objectKeys)
    const member = await signIn('music-backfill', 'user')
    expect(
      (await read<{ items: LibraryTrack[] }>(member.cookie, '/api/music-library/tracks')).items,
    ).not.toContainEqual(expect.objectContaining({ title: 'Paranoid Android', format: 'mp3' }))

    const result = await refileUnfiledUploads(createDeps(testEnv))
    expect(result.published).toBeGreaterThanOrEqual(1)
    expect((await read<{ items: LibraryTrack[] }>(member.cookie, '/api/music-library/tracks')).items).toContainEqual(
      expect.objectContaining({ title: 'Paranoid Android', format: 'mp3', trackNumber: 2 }),
    )
    instance.ws.close(1000, 'done')
  })

  it('files a downloaded NetEase song after the single-track Retry-After expires [spec: music/playlists/filed-when-known]', async () => {
    const identity = vi
      .fn()
      .mockImplementationOnce(() =>
        Response.json({ state: 'pending' }, { status: 202, headers: { 'Retry-After': '31' } }),
      )
      .mockImplementationOnce(() =>
        Response.json({ state: 'pending' }, { status: 202, headers: { 'Retry-After': '19' } }),
      )
      .mockImplementation(() => Response.json({ airmeta: { song: PARANOID_SONG, album: ALBUM_ID, artist: ARTIST_ID } }))
    const netease = vi.fn(() =>
      Response.json({
        url: 'https://index.test/dl/501',
        headers: {},
        quality: 'hires',
        extension: 'flac',
        contentType: 'audio/flac',
        contentLength: 6,
      }),
    )
    stubUpstreams(identity, netease)
    const instance = await configureInstance()
    const member = instance.admin
    const deps = createDeps(testEnv)
    const songKey = 'netease:track:501'
    await deps.musicSourcesRepo.save({
      id: crypto.randomUUID(),
      platform: 'netease',
      externalAccountId: 'account-1',
      indexOrigin: 'https://index.test',
      displayName: 'Instance source',
      avatarUrl: null,
      credentialsEncrypted: await encryptConnectorPayload(testEnv.connectorCredentialsSecret, ['MUSIC_U=test']),
      now: Date.now(),
    })
    const [trackId, unknownId] = await deps.songsRepo.record([
      {
        provider: 'netease',
        externalId: '501',
        title: 'Paranoid Android',
        artists: ['Radiohead'],
        coverUrl: null,
        durationMs: 383_400,
        album: {
          externalId: '100',
          title: 'OK Computer (NetEase edition)',
          artists: ['Radiohead'],
          releaseDate: '1997-05-21',
          coverUrl: null,
          discNumber: 1,
          trackNumber: 2,
          refreshed: true,
        },
      },
      {
        provider: 'netease',
        externalId: '502',
        title: '无人知晓',
        artists: ['Nobody'],
        coverUrl: null,
        durationMs: 200_000,
        album: null,
      },
    ])
    for (const id of [trackId, unknownId])
      await deps.memberStateRepo.setFavorite(member.userId, id, Date.now(), Date.now())
    const list = await deps.playlistsRepo.create({ ownerUserId: member.userId, name: 'NetEase', itemIds: [trackId] })
    directSearchJobs.length = 0
    const requestStarted = Date.now()
    const asked = await apiFetch(`/api/playlists/${list.id}/requests`, { method: 'POST', cookie: member.cookie })
    expect(await asked.json()).toEqual({ requested: 1, remaining: 0 })
    const [search] = directSearchJobs
    expect(directSearchJobs).toEqual([{ type: 'request_fulfilment', requestId: expect.any(String), directSong: true }])
    const ack = vi.fn()
    const assignment = nextWsMessage(instance.ws)
    await worker.queue(
      { messages: [{ body: search, ack, retry: vi.fn() }] } as unknown as Parameters<typeof worker.queue>[0],
      testEnv,
    )
    expect(ack).toHaveBeenCalledOnce()
    expect(netease).toHaveBeenCalledOnce()
    expect(identity).not.toHaveBeenCalled()
    expect(Date.now() - requestStarted).toBeLessThan(60_000)
    const { downloadId, uploadToken } = JSON.parse(await assignment) as { downloadId: string; uploadToken: string }
    const auth = { Authorization: `Bearer ${uploadToken}` }
    const runtime = { ...testEnv, ...(await resolveRuntimeEnv(testEnv)) }
    const cdnName = 'obj%2Fwo3DlMOGwrbDjj7DisKw%2F20891628281%2Fd265209b321b2358d7ccacbc5c8c8854.flac'
    const manifestResponse = await apiFetch(
      `/api/downloads/${downloadId}/manifest`,
      {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ files: [{ path: cdnName, sizeBytes: 6, fileIdx: 0 }] }),
      },
      runtime,
    )
    expect(manifestResponse.status).toBe(200)
    expect(identity).not.toHaveBeenCalled()
    const manifest = (await manifestResponse.json()) as {
      files: Array<{ upload: { id: string; objectKey: string; parts: Array<{ url: string }> } }>
    }
    const upload = manifest.files[0]?.upload
    expect(upload?.objectKey).toBe(
      'library/Music/Radiohead/OK Computer (NetEase edition) (1997)/01-02 Paranoid Android.flac',
    )
    const part = await fetch(upload?.parts[0].url as string, { method: 'PUT', body: 'abcdef' })
    const completion = await apiFetch(
      `/api/downloads/${downloadId}/uploads/${upload?.id}/completion`,
      {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
      },
      runtime,
    )
    expect(completion.status).toBe(201)
    expect(await deps.downloadsRepo.findById(downloadId)).toMatchObject({ status: 'completed' })
    expect(identity).toHaveBeenCalledOnce()
    const key = sourceSongFilingKey(songKey, downloadId) as string
    const queued = await latestJob(deps, 'event_delivery', key)
    expect(queued).toMatchObject({ status: 'queued' })
    const jobs = jobHandlers(testEnv, deps)
    const jobId = queued?.id as string
    const now = Date.now()
    expect(queued).toMatchObject({ id: jobId, status: 'queued', progress: 1 })
    expect(queued?.runAfter).toBeGreaterThanOrEqual(now + 30_000)
    await runJob(deps, jobId, jobs, () => (queued?.runAfter ?? now) - 1)
    expect(identity).toHaveBeenCalledTimes(1)
    expect(
      (await read<{ items: LibraryTrack[] }>(member.cookie, '/api/music-library/tracks')).items,
    ).not.toContainEqual(expect.objectContaining({ songKey: PARANOID_KEY }))
    await runJob(deps, jobId, jobs, () => queued?.runAfter ?? now)
    const secondRetry = await latestJob(deps, 'event_delivery', key)
    expect(secondRetry).toMatchObject({ id: jobId, status: 'queued', progress: 2 })
    await runJob(deps, jobId, jobs, () => secondRetry?.runAfter ?? now)
    expect(identity).toHaveBeenCalledTimes(3)
    expect(await latestJob(deps, 'event_delivery', key)).toMatchObject({ id: jobId, status: 'succeeded' })
    expect(await deps.requestsRepo.get(search?.requestId as string)).toMatchObject({
      status: 'completed',
      mediaKey: PARANOID_KEY,
      sourceTrackId: trackId,
    })

    const liked = async () =>
      (await read<{ items: FavoriteSong[] }>(member.cookie, '/api/library/music/favorites')).items.sort((a, b) =>
        a.title.localeCompare(b.title),
      )
    expect((await liked()).map((song) => [song.title, song.identity])).toEqual([
      ['Paranoid Android', 'matched'],
      ['无人知晓', 'pending'],
    ])

    const songs = await read<{ items: LibraryTrack[] }>(member.cookie, '/api/music-library/tracks')
    const filed = songs.items.find((track) => track.title === 'Paranoid Android' && track.format === 'flac')
    expect(filed).toMatchObject({
      albumKey: ALBUM_KEY,
      albumTitle: 'OK Computer',
      trackNumber: 2,
      songKey: PARANOID_KEY,
    })
    const stream = await apiFetch(`/api/music-library/tracks/${filed?.id}/stream`, { cookie: member.cookie })
    expect(stream.status).toBe(302)
    expect(stream.headers.get('location')).toContain(MOCK_S3_ORIGIN)
    expect((await liked()).map((song) => [song.title, song.held])).toEqual([
      ['Paranoid Android', true],
      ['无人知晓', false],
    ])
    instance.ws.close(1000, 'done')
  })
})
