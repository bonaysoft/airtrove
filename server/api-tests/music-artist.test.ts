import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { artistAnswer, mb } from './airmeta-answers'
import { sessionCookie, sessionInsert } from './sessions'

afterEach(() => vi.unstubAllGlobals())

const MBID = mb('a74b1b7f-71a5-4011-9441-d0b5e4122711')
const ALBUM_MBID = 'b1392450-e666-3926-a536-22c65f834433'
const ALBUMS_PATH = `/api/music/artists/${MBID}/albums`
const TOP_TRACKS_PATH = `/api/music/artists/${MBID}/recordings`
const FALLBACK = `https://coverartarchive.org/release-group/${ALBUM_MBID}/front`
const ARTIST_KEY = encodeURIComponent(`airmeta:artist:${MBID}`)
const SUMMARY = 'Radiohead are an English rock band formed in Abingdon, Oxfordshire, in 1985.'

async function signIn(): Promise<string> {
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, 'Admin', ?, 'admin', 0, ?, ?)`,
    ).bind('admin-user', 'admin@app.test', Date.now(), Date.now()),
    sessionInsert(env.DB, 'admin-user', token),
  ])
  return await sessionCookie(token)
}

function request(path: string, cookie: string, origin: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set('cookie', cookie)
  if (init?.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), {
    ...env,
    AIRMETA_ORIGIN: origin,
  })
}

function airmeta(providers: string[], profile: (url: URL) => Response | undefined) {
  const read = async (input: string | URL): Promise<Response> => {
    const url = new URL(input.toString())
    if (url.pathname === '/api/mirrors/providers') {
      return Response.json({ items: providers.map((id) => ({ id, basePath: `/api/mirrors/${id}` })) })
    }
    if (url.pathname === `/api/music/artists/${MBID}`) {
      return (
        profile(url) ??
        Response.json({
          ...artistAnswer(MBID, 'Radiohead'),
          type: 'Group',
          country: 'GB',
          disambiguation: null,
          beginYear: 1991,
          endYear: null,
          genres: ['alternative rock'],
          imageUrl: null,
          thumbnailUrl: null,
          imageSource: null,
          backgroundUrl: null,
          biography: null,
          links: { deezerId: null, wikidataId: null },
          members: [],
          groups: [],
          listens: null,
          degraded: false,
        })
      )
    }
    if (url.pathname === TOP_TRACKS_PATH) {
      return profile(url) ?? Response.json({ requestedId: MBID, degraded: false, items: [] })
    }
    if (url.pathname === `/api/music/artists/${MBID}/similar-artists`) {
      return Response.json({
        requestedId: MBID,
        degraded: false,
        items: [{ airmetaId: null, deezerId: '1', name: 'Other artist', imageUrl: null, thumbnailUrl: null }],
      })
    }
    if (url.pathname === ALBUMS_PATH) {
      return (
        profile(url) ??
        Response.json({
          requestedId: MBID,
          artist: { airmetaId: MBID, name: 'Radiohead', imageUrl: null, deezerId: null },
          items: [
            {
              airmetaId: mb(ALBUM_MBID),
              title: 'OK Computer',
              aliases: [],
              disambiguation: null,
              artist: 'Radiohead',
              primaryType: 'Album',
              secondaryTypes: [],
              appearance: false,
              listenCount: null,
              firstReleaseDate: '1997-05-21',
              imageUrl: null,
              thumbnailUrl: null,
              fallbackImageUrl: FALLBACK,
              coverSource: null,
              deezer: null,
            },
          ],
        })
      )
    }
    return profile(url) ?? new Response('not found', { status: 404 })
  }
  const fetch = vi.fn(read)
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('artist page profile', () => {
  it("shows the artist's Deezer photo, fanart.tv background and English Wikipedia summary read through AirMeta [spec: music/artists/profile] [spec: music/artists/profile]", async () => {
    const origin = 'https://airmeta-artist.app.test'
    const cookie = await signIn()
    const fetch = airmeta(['musicbrainz', 'deezer', 'fanart', 'wikidata', 'wikipedia'], (url) => {
      if (url.pathname === `/api/music/artists/${MBID}`) {
        return Response.json({
          ...artistAnswer(MBID, 'Radiohead'),
          type: 'Group',
          country: 'GB',
          disambiguation: null,
          beginYear: 1991,
          endYear: null,
          genres: ['alternative rock'],
          imageUrl: 'https://cdn/radiohead.jpg',
          thumbnailUrl: null,
          imageSource: 'deezer',
          backgroundUrl: 'https://fanart/radiohead-wide.jpg',
          biography: { summary: SUMMARY, url: 'https://en.wikipedia.org/wiki/Radiohead', language: 'en' },
          links: { deezerId: '399', wikidataId: 'Q44190' },
          members: [],
          groups: [],
          listens: null,
          degraded: false,
        })
      }
      if (url.pathname === ALBUMS_PATH) {
        return Response.json({
          requestedId: MBID,
          artist: { airmetaId: MBID, name: 'Radiohead', imageUrl: 'https://cdn/radiohead.jpg', deezerId: '399' },
          items: [
            {
              airmetaId: mb(ALBUM_MBID),
              title: 'OK Computer',
              aliases: [],
              disambiguation: null,
              artist: 'Radiohead',
              primaryType: 'Album',
              secondaryTypes: [],
              appearance: false,
              listenCount: null,
              firstReleaseDate: '1997-05-21',
              imageUrl: 'https://cdn/ok-large.jpg',
              thumbnailUrl: 'https://cdn/ok-small.jpg',
              fallbackImageUrl: null,
              coverSource: 'deezer',
              deezer: { albumId: '123' },
            },
          ],
        })
      }
    })

    fetch.mockClear()
    const response = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, origin)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      name: 'Radiohead',
      similarArtists: [{ name: 'Other artist', id: null }],
      photoUrl: 'https://cdn/radiohead.jpg',
      backgroundUrl: 'https://fanart/radiohead-wide.jpg',
      biography: { summary: SUMMARY, url: 'https://en.wikipedia.org/wiki/Radiohead' },
      albums: [
        {
          mediaKey: `airmeta:album:${mb(ALBUM_MBID)}`,
          coverArt: { frontUrl: 'https://cdn/ok-large.jpg', frontThumbnailUrl: 'https://cdn/ok-small.jpg' },
        },
      ],
    })
    const paths = fetch.mock.calls.map(([input]) => new URL(input.toString()).pathname)
    expect(paths.filter((path) => path === ALBUMS_PATH)).toHaveLength(1)
    expect(
      paths.some((path) => /release-group|\/api\/mirrors\/deezer\/|\/api\/mirrors\/coverartarchive\//.test(path)),
    ).toBe(false)
  })

  it('reports a composed albums rate limit as metadata-busy', async () => {
    const cookie = await signIn()
    const origin = 'https://airmeta-artist-busy.app.test'
    airmeta(['musicbrainz'], (url) =>
      url.pathname === ALBUMS_PATH ? new Response(null, { status: 429, headers: { 'Retry-After': '30' } }) : undefined,
    )

    const response = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, origin)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ type: 'https://app.test/problems/metadata-busy' })
  })

  it('opens the artist page without a photo or biography when the sources do not know the artist or AirMeta does not list them [spec: music/artists/profile-partial]', async () => {
    const cookie = await signIn()
    const knownNowhere = 'https://airmeta-unknown.app.test'
    airmeta(['musicbrainz', 'deezer', 'wikidata', 'wikipedia'], () => undefined)
    const unknown = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, knownNowhere)
    expect(unknown.status).toBe(200)
    expect(await unknown.json()).toMatchObject({
      name: 'Radiohead',
      photoUrl: null,
      biography: null,
      albums: [
        {
          coverArt: { frontUrl: null, frontThumbnailUrl: null },
          fallbackImageUrl: `${knownNowhere}/api/music/covers/release-group/${ALBUM_MBID}/front`,
        },
      ],
    })

    const unlisted = 'https://airmeta-unlisted.app.test'
    airmeta(['musicbrainz'], (url) => {
      if (url.pathname === ALBUMS_PATH || url.pathname === `/api/music/artists/${MBID}`) return undefined
      throw new Error('a source AirMeta does not list was read')
    })
    const bare = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, unlisted)
    expect(bare.status).toBe(200)
    expect(await bare.json()).toMatchObject({ name: 'Radiohead', photoUrl: null, biography: null })
  })

  it('loads the whole discography with each kind, listen count and cover, the top songs and the members, one read each', async () => {
    const cookie = await signIn()
    const origin = 'https://airmeta-artist-whole.app.test'
    const release = (id: string, title: string, kind: Record<string, unknown>) => ({
      airmetaId: mb(id),
      title,
      aliases: [],
      disambiguation: null,
      artist: 'Radiohead',
      primaryType: 'Album',
      secondaryTypes: [],
      appearance: false,
      listenCount: null,
      firstReleaseDate: '2000-01-01',
      imageUrl: null,
      thumbnailUrl: null,
      fallbackImageUrl: `https://coverartarchive.org/release-group/${id}/front`,
      coverSource: null,
      deezer: null,
      ...kind,
    })
    const ids = Array.from({ length: 5 }, (_, index) => `b1392450-e666-3926-a536-22c65f83443${index}`)
    const fetch = airmeta(['musicbrainz'], (url) => {
      if (url.pathname === ALBUMS_PATH) {
        return Response.json({
          requestedId: MBID,
          artist: { airmetaId: MBID, name: 'Radiohead', imageUrl: null, deezerId: null },
          items: [
            release(ids[0], 'Kid A', {
              listenCount: 15086135,
              imageUrl: 'https://cdn/kid-a.jpg',
              thumbnailUrl: 'https://cdn/kid-a-small.jpg',
              fallbackImageUrl: null,
              coverSource: 'deezer',
              deezer: { albumId: '1' },
            }),
            release(ids[1], 'Creep', { primaryType: 'Single', listenCount: 30 }),
            release(ids[2], 'I Might Be Wrong', { secondaryTypes: ['Live'], listenCount: 900 }),
            release(ids[3], 'TKOL RMX', { secondaryTypes: ['Compilation', 'Remix'] }),
            release(ids[4], 'Help!', { appearance: true, artist: 'Various Artists' }),
          ],
        })
      }
      if (url.pathname === TOP_TRACKS_PATH) {
        return Response.json({
          requestedId: MBID,
          degraded: false,
          items: [
            {
              airmetaId: mb(ids[0]),
              title: 'Karma Police',
              artist: 'Radiohead',
              length: 262426,
              listenCount: 3890683,
              listenerCount: 283512,
              release: { mbid: ids[1], title: 'OK Computer' },
              imageUrl: 'https://coverartarchive.org/release/x/1-500.jpg',
              thumbnailUrl: 'https://coverartarchive.org/release/x/1-250.jpg',
            },
            {
              airmetaId: mb(ids[1]),
              title: 'Creep',
              artist: 'Radiohead',
              length: null,
              listenCount: 3000000,
              listenerCount: null,
              release: null,
              imageUrl: null,
              thumbnailUrl: null,
            },
          ],
        })
      }
      if (url.pathname === `/api/music/artists/${MBID}`) {
        return Response.json({
          ...artistAnswer(MBID, 'Radiohead'),
          type: 'Group',
          country: 'GB',
          disambiguation: null,
          beginYear: 1991,
          endYear: null,
          genres: [],
          imageUrl: null,
          thumbnailUrl: null,
          imageSource: null,
          backgroundUrl: null,
          biography: null,
          links: { deezerId: null, wikidataId: null },
          members: [{ airmetaId: mb(ids[2]), name: 'Thom Yorke', beginYear: null, endYear: null, ended: false }],
          groups: [],
          listens: { listenCount: 503541, listenerCount: 12122 },
          degraded: false,
        })
      }
    })

    fetch.mockClear()
    const response = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, origin)
    expect(response.status).toBe(200)
    const page = (await response.json()) as { essentialAlbums: unknown[] }
    expect(page).toMatchObject({
      albums: [
        {
          title: 'Kid A',
          primaryType: 'Album',
          secondaryTypes: [],
          appearance: false,
          listenCount: 15086135,
          coverArt: { frontUrl: 'https://cdn/kid-a.jpg', frontThumbnailUrl: 'https://cdn/kid-a-small.jpg' },
        },
        { title: 'Creep', primaryType: 'Single', listenCount: 30 },
        { title: 'I Might Be Wrong', secondaryTypes: ['Live'] },
        {
          title: 'TKOL RMX',
          secondaryTypes: ['Compilation', 'Remix'],
          coverArt: { frontUrl: null, frontThumbnailUrl: null },
          fallbackImageUrl: `${origin}/api/music/covers/release-group/${ids[3]}/front`,
        },
        { title: 'Help!', appearance: true, artist: 'Various Artists' },
      ],
      essentialAlbums: [{ title: 'Kid A' }],
      topTracks: [
        {
          mediaKey: `airmeta:song:${mb(ids[0])}`,
          title: 'Karma Police',
          durationMs: 262426,
          listenCount: 3890683,
          albumTitle: 'OK Computer',
          coverUrl: 'https://coverartarchive.org/release/x/1-500.jpg',
          thumbnailUrl: 'https://coverartarchive.org/release/x/1-250.jpg',
        },
        { title: 'Creep', albumTitle: null, coverUrl: null },
      ],
      members: [{ mediaKey: `airmeta:artist:${mb(ids[2])}`, name: 'Thom Yorke' }],
      groups: [],
      listens: { listenCount: 503541, listenerCount: 12122 },
    })
    expect(page.essentialAlbums).toHaveLength(1)
    const paths = fetch.mock.calls
      .map(([input]) => new URL(input.toString()).pathname)
      .filter((path) => path !== '/api/mirrors/providers')
    expect(paths.sort()).toEqual(
      [`/api/music/artists/${MBID}`, ALBUMS_PATH, `/api/music/artists/${MBID}/similar-artists`, TOP_TRACKS_PATH].sort(),
    )
  })

  it('leaves the top songs out without an error when AirMeta cannot rank them', async () => {
    const cookie = await signIn()
    const origin = 'https://airmeta-artist-unranked.app.test'
    airmeta(['musicbrainz'], (url) => {
      if (url.pathname === TOP_TRACKS_PATH) {
        return Response.json({ requestedId: MBID, degraded: true, items: [] })
      }
    })
    const degraded = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, origin)
    expect(degraded.status).toBe(200)
    expect(await degraded.json()).toMatchObject({ name: 'Radiohead', topTracks: [] })

    const failing = 'https://airmeta-artist-unranked-down.app.test'
    airmeta(['musicbrainz'], (url) =>
      url.pathname === TOP_TRACKS_PATH ? new Response('down', { status: 502 }) : undefined,
    )
    const down = await request(`/api/catalog/artists/${ARTIST_KEY}`, cookie, failing)
    expect(down.status).toBe(200)
    expect(await down.json()).toMatchObject({ name: 'Radiohead', topTracks: [] })
  })
})
