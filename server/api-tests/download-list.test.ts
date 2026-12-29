import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { albumKey, artistKey, movieKey, PROVIDERS, seriesKey } from '@server/modules/library'
import type { DownloadWork } from '@shared/types/acquisition'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testLibrary } from './library-fixtures'
import { seedProLicense } from './pro-license'
import { insertRequest } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'

beforeEach(seedProLicense)
afterEach(() => vi.unstubAllGlobals())

const testEnv = {
  ...env,
  connectorCredentialsSecret: '0123456789abcdef0123456789abcdef',
  downloadResourceRefSecret: 'fedcba9876543210fedcba9876543210',
}

const ALBUM_ID = '019ff41a-7da6-708f-8b05-44d4d0370001'
const SONG_ID = '019ff41a-7da6-708f-8b05-44d4d0370002'
const REQUESTED_SONG_ID = '019ff41a-7da6-708f-8b05-44d4d0370003'
const SEARCHED_SONG_ID = '019ff41a-7da6-708f-8b05-44d4d0370004'
const BOOK_ID = '019ff41a-7da6-708f-8b05-44d4d0370005'
const ALBUM_COVER = 'https://images.example/album-cover.jpg'

type Session = { userId: string; cookie: string }

function api(path: string, session: Session, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

async function signIn(name: string, role: 'user' | 'admin'): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)`,
    ).bind(userId, name, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

async function createDownloader(admin: Session): Promise<string> {
  const response = await api('/api/downloaders', admin, {
    method: 'POST',
    body: JSON.stringify({ description: 'Home node', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { id: string }).id
}

async function insertDownload(input: {
  userId: string
  downloaderId: string
  resourceKey: string
  title: string
  work?: { title: string; creators: string[]; imageUrl: string | null }
  requestId?: string
  at: number
}): Promise<string> {
  const id = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_key,
       downloader_id, info_hash, spec_json, status, downloaded_bytes, request_id, created_at, updated_at)
     VALUES (?, ?, ?, 'hash', 'ref', ?, ?, NULL, ?, 'running', 0, ?, ?, ?)`,
  )
    .bind(
      id,
      input.userId,
      `key-${id}`,
      input.resourceKey,
      input.downloaderId,
      JSON.stringify({
        sourceType: 'magnet',
        uri: 'magnet:?xt=urn:btih:b3f1c2',
        title: input.title,
        ...(input.work && { work: input.work }),
      }),
      input.requestId ?? null,
      input.at,
      input.at,
    )
    .run()
  return id
}

async function holdCatalog() {
  const catalog = testLibrary().libraryCatalog
  await catalog.describe({
    collection: 'movies',
    items: [{ key: movieKey(741001), card: { title: 'List Film', year: 2026, details: { posterPath: '/film.jpg' } } }],
  })
  await catalog.describe({
    collection: 'tvshows',
    items: [{ key: seriesKey(95396), card: { title: 'Severance', details: { posterPath: '/severance.jpg' } } }],
  })
  await catalog.describe({
    collection: 'books',
    items: [
      {
        key: { type: 'Book', provider: PROVIDERS.airmetaBook, externalId: BOOK_ID },
        card: {
          title: 'Matilda',
          details: { creators: ['Roald Dahl'], posterPath: 'https://images.example/matilda.jpg' },
        },
      },
    ],
  })
  const album = [
    { key: artistKey(`${ALBUM_ID}-artist`), card: { title: 'Utada Hikaru' } },
    {
      key: albumKey(ALBUM_ID),
      card: { title: 'Distance', year: 2001, details: { creators: ['Utada Hikaru'], posterPath: ALBUM_COVER } },
    },
  ]
  await catalog.describe({
    collection: 'music',
    items: [
      ...album,
      {
        key: { type: 'Audio', provider: PROVIDERS.airmetaAlbumTrack, externalId: `${ALBUM_ID}/1/1` },
        indexNumber: 1,
        parentIndexNumber: 1,
        externalIds: [{ provider: PROVIDERS.airmetaSong, externalId: SONG_ID }],
        card: { title: 'Can You Keep A Secret?', details: { creators: ['Utada Hikaru'] } },
      },
    ],
  })
  const [, , requested] = await catalog.describe({
    collection: 'music',
    items: [
      ...album,
      {
        key: { type: 'Audio', provider: PROVIDERS.airmetaAlbumTrack, externalId: `${ALBUM_ID}/1/2` },
        indexNumber: 2,
        parentIndexNumber: 1,
        externalIds: [{ provider: PROVIDERS.airmetaSong, externalId: REQUESTED_SONG_ID }],
        card: { title: 'Lucky Day', details: { creators: ['Utada Hikaru', 'Shiina Ringo'] } },
      },
    ],
  })
  return { requestedSongItemId: requested as string }
}

describe('the downloads list', () => {
  it('gives every download the title, picture and kind of its work in one answer, reading nothing outside [spec: downloads/list/composed]', async () => {
    const admin = await signIn('Ada', 'admin')
    const member = await signIn('Mia', 'user')
    const downloaderId = await createDownloader(admin)
    const { requestedSongItemId } = await holdCatalog()
    await insertRequest({
      id: crypto.randomUUID(),
      userId: member.userId,
      itemId: requestedSongItemId,
      status: 'approved',
    }).run()
    const requestId = (
      await env.DB.prepare('SELECT id FROM requests WHERE item_id = ?')
        .bind(requestedSongItemId)
        .first<{ id: string }>()
    )?.id as string
    const at = Date.now()
    const ids = {
      film: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: 'tmdb:movie:741001',
        title: 'List.Film.2026.1080p',
        at: at - 1,
      }),
      episode: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: 'tmdb:tv:95396',
        title: 'Severance.S02E07.2160p',
        at: at - 2,
      }),
      book: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: `airmeta:book:${BOOK_ID}`,
        title: 'Roald Dahl - Matilda (1988) EPUB',
        at: at - 3,
      }),
      album: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: `airmeta:album:${ALBUM_ID}`,
        title: 'Utada Hikaru - Distance (2001) FLAC',
        at: at - 4,
      }),
      song: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: `airmeta:song:${SONG_ID}`,
        title: 'Utada.Hikaru-Can.You.Keep.A.Secret.FLAC',
        at: at - 5,
      }),
      requested: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: `airmeta:song:${REQUESTED_SONG_ID}`,
        title: 'Utada.Hikaru-Lucky.Day.FLAC',
        requestId,
        at: at - 6,
      }),
      searched: await insertDownload({
        userId: member.userId,
        downloaderId,
        resourceKey: `airmeta:song:${SEARCHED_SONG_ID}`,
        title: 'Shiina.Ringo-Marunouchi.Sadistic.MP3',
        work: {
          title: 'Marunouchi Sadistic',
          creators: ['Shiina Ringo'],
          imageUrl: 'https://images.example/muzai.jpg',
        },
        at: at - 7,
      }),
    }
    const fetched: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      fetched.push(input instanceof Request ? input.url : String(input))
      return new Response('down', { status: 503 })
    })

    const response = await api('/api/downloads?include=work&pageSize=20', member)

    expect(response.status).toBe(200)
    const page = (await response.json()) as { items: Array<{ id: string; work?: DownloadWork }> }
    const works = new Map(page.items.map((item) => [item.id, item.work]))
    expect(works.get(ids.film)).toMatchObject({
      kind: 'film',
      title: 'List Film',
      year: '2026',
      imageUrl: expect.stringContaining('/film.jpg'),
    })
    expect(works.get(ids.episode)).toMatchObject({
      kind: 'episode',
      title: 'Severance',
      seasonNumber: 2,
      episodeNumber: 7,
      imageUrl: expect.stringContaining('/severance.jpg'),
    })
    expect(works.get(ids.book)).toMatchObject({
      kind: 'book',
      title: 'Matilda',
      creators: ['Roald Dahl'],
      imageUrl: 'https://images.example/matilda.jpg',
    })
    expect(works.get(ids.album)).toMatchObject({
      kind: 'album',
      title: 'Distance',
      creators: ['Utada Hikaru'],
      imageUrl: ALBUM_COVER,
    })
    expect(works.get(ids.song)).toMatchObject({
      kind: 'song',
      title: 'Can You Keep A Secret?',
      creators: ['Utada Hikaru'],
      imageUrl: ALBUM_COVER,
    })
    expect(works.get(ids.requested)).toMatchObject({
      kind: 'song',
      title: 'Lucky Day',
      creators: ['Utada Hikaru', 'Shiina Ringo'],
      imageUrl: ALBUM_COVER,
    })
    expect(works.get(ids.searched)).toMatchObject({
      kind: 'song',
      title: 'Marunouchi Sadistic',
      creators: ['Shiina Ringo'],
      imageUrl: 'https://images.example/muzai.jpg',
    })
    expect(fetched).toEqual([])

    const tasks = (await (await api('/api/node-tasks?pageSize=50', admin)).json()) as {
      items: Array<{ id: string; work: DownloadWork | null }>
    }
    expect(new Map(tasks.items.map((task) => [task.id, task.work?.title]))).toEqual(
      new Map([
        [ids.film, 'List Film'],
        [ids.episode, 'Severance'],
        [ids.book, 'Matilda'],
        [ids.album, 'Distance'],
        [ids.song, 'Can You Keep A Secret?'],
        [ids.requested, 'Lucky Day'],
        [ids.searched, 'Marunouchi Sadistic'],
      ]),
    )
    expect(fetched).toEqual([])
  })

  it('counts the caller’s downloads by status and their running speeds in one answer [spec: downloads/list/both-speeds-summed]', async () => {
    const admin = await signIn('Ada', 'admin')
    const member = await signIn('Mia', 'user')
    const other = await signIn('Lee', 'user')
    const downloaderId = await createDownloader(admin)
    const insert = (userId: string, status: string, downloadBps: number, storageUploadBps = 0) =>
      env.DB.prepare(
        `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_key,
           downloader_id, info_hash, spec_json, status, download_bps,
           storage_upload_bps, created_at, updated_at)
         VALUES (?, ?, ?, 'hash', 'ref', 'release:1', ?, NULL, '{}', ?, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        userId,
        crypto.randomUUID(),
        downloaderId,
        status,
        downloadBps,
        storageUploadBps,
        Date.now(),
        Date.now(),
      )

    await env.DB.batch([
      insert(member.userId, 'running', 200),
      insert(member.userId, 'running', 0, 90),
      insert(member.userId, 'paused', 0),
      insert(member.userId, 'completed', 0),
      insert(member.userId, 'failed', 0),
      insert(other.userId, 'running', 999, 999),
    ])

    const response = await api('/api/download-overview', member)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      counts: { all: 5, running: 2, paused: 1, completed: 1, failed: 1, canceled: 0 },
      downloadBps: 200,
      storageUploadBps: 90,
    })
  })
})
