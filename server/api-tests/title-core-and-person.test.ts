import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { seriesKey } from '@server/modules/library'
import { resetMetadataCloudListings } from '@server/modules/metadata/gateways/metadata-cloud'
import { resetTmdbGenreLists, resetTmdbTitleCoreMemo } from '@server/modules/metadata/providers/tmdb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testLibrary } from './library-fixtures'
import { sessionCookie, sessionInsert } from './sessions'

const AIRMETA = 'https://title-core.app.test'

afterEach(() => {
  vi.unstubAllGlobals()
  resetMetadataCloudListings()
  resetTmdbGenreLists()
  resetTmdbTitleCoreMemo()
})

function request(path: string, cookie: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set('cookie', cookie)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/merge-patch+json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), {
    ...env,
    AIRMETA_ORIGIN: AIRMETA,
  })
}

async function signIn(role: 'admin' | 'user' = 'user'): Promise<string> {
  const id = `${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(id, role, `${id}@app.test`, role, now, now),
    sessionInsert(env.DB, id, token),
  ])
  return await sessionCookie(token)
}

describe('title core and extras split', () => {
  it('reads TMDB once per movie in core (plus memoised genres), and loads collection, director films and add-ons only in extras', async () => {
    const cookie = await signIn('admin')
    const airmetaReads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        airmetaReads.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/api/mirrors/providers') {
          return Response.json({
            items: [
              { id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' },
              { id: 'omdb', name: 'OMDb', basePath: '/api/mirrors/omdb' },
              { id: 'fanart', name: 'fanart.tv', basePath: '/api/mirrors/fanart' },
            ],
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/genre/movie/list') {
          return Response.json({ genres: [{ id: 878, name: 'Science Fiction' }] })
        }
        if (url.pathname === '/api/mirrors/tmdb/movie/693134') {
          return Response.json({
            id: 693134,
            title: 'Dune: Part Two',
            original_title: 'Dune: Part Two',
            overview: 'Paul Atreides unites with the Fremen.',
            release_date: '2024-02-27',
            original_language: 'en',
            genres: [{ id: 878, name: 'Science Fiction' }],
            belongs_to_collection: { id: 726871, name: 'Dune Collection' },
            credits: {
              cast: [{ id: 1, name: 'Timothée Chalamet', character: 'Paul Atreides' }],
              crew: [{ id: 137427, name: 'Denis Villeneuve', job: 'Director' }],
            },
            external_ids: { imdb_id: 'tt15239678' },
            recommendations: {
              results: [{ id: 438631, title: 'Dune', release_date: '2021-09-15', genre_ids: [878] }],
            },
            images: { logos: [] },
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/movie/438631') {
          return Response.json({
            id: 438631,
            title: 'Dune',
            original_title: 'Dune',
            overview: 'A noble family becomes embroiled in a war.',
            release_date: '2021-09-15',
            original_language: 'en',
            genres: [{ id: 878, name: 'Science Fiction' }],
            recommendations: {
              results: [{ id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27', genre_ids: [878] }],
            },
            images: { logos: [] },
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/collection/726871') {
          return Response.json({
            id: 726871,
            name: 'Dune Collection',
            parts: [
              { id: 438631, title: 'Dune', release_date: '2021-09-15', genre_ids: [878] },
              { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27', genre_ids: [878] },
            ],
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/person/137427/movie_credits') {
          return Response.json({
            crew: [{ id: 329865, title: 'Arrival', release_date: '2016-11-10', job: 'Director', popularity: 50 }],
          })
        }
        if (url.pathname.startsWith('/api/mirrors/omdb')) {
          return Response.json({
            Response: 'True',
            Title: 'Dune: Part Two',
            Ratings: [{ Source: 'Internet Movie Database', Value: '8.5/10' }],
          })
        }
        if (url.pathname.startsWith('/api/mirrors/fanart/movies/693134')) {
          return Response.json({ hdmovielogo: [{ url: 'https://assets.fanart.tv/dune.png', lang: 'en', likes: '5' }] })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const core = await request('/api/catalog/movies/693134?language=en-US', cookie)
    expect(core.status).toBe(200)
    const coreBody = (await core.json()) as Record<string, unknown>
    expect(coreBody).toMatchObject({
      id: 693134,
      title: 'Dune: Part Two',
      collection: null,
      directorFilms: [],
      links: { extras: 'https://app.test/api/catalog/movies/693134/extras' },
    })
    expect(coreBody).not.toHaveProperty('externalRatings')
    expect(airmetaReads.map((path) => path.split('?')[0])).toEqual([
      '/api/mirrors/providers',
      '/api/mirrors/tmdb/movie/693134',
      '/api/mirrors/tmdb/genre/movie/list',
    ])

    airmetaReads.length = 0
    const second = await request('/api/catalog/movies/438631?language=en-US', cookie)
    expect(second.status).toBe(200)
    expect(airmetaReads.map((path) => path.split('?')[0])).toEqual(['/api/mirrors/tmdb/movie/438631'])

    airmetaReads.length = 0
    const extras = await request('/api/catalog/movies/693134/extras?language=en-US', cookie)
    expect(extras.status).toBe(200)
    expect(await extras.json()).toEqual({
      collection: {
        id: 726871,
        name: 'Dune Collection',
        parts: [
          expect.objectContaining({ id: 438631, title: 'Dune' }),
          expect.objectContaining({ id: 693134, title: 'Dune: Part Two' }),
        ],
      },
      directorFilms: [expect.objectContaining({ id: 329865, title: 'Arrival' })],
      externalRatings: [{ source: 'imdb', value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' }],
      logoUrl: 'https://assets.fanart.tv/dune.png',
    })
    const extraPaths = airmetaReads.map((path) => path.split('?')[0])
    expect(extraPaths).not.toContain('/api/mirrors/tmdb/movie/693134')
    expect(extraPaths).toEqual(
      expect.arrayContaining([
        '/api/mirrors/tmdb/collection/726871',
        '/api/mirrors/tmdb/person/137427/movie_credits',
        '/api/mirrors/omdb/',
        '/api/mirrors/fanart/movies/693134',
      ]),
    )
  })

  it('reads TMDB once in original-language mode using translations instead of a second details pass', async () => {
    const cookie = await signIn('admin')
    const saved = await request('/api/metadata/preferences', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ language: 'original' }),
    })
    expect(saved.status).toBe(200)

    const airmetaReads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        airmetaReads.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname === '/api/mirrors/tmdb/movie/129') {
          return Response.json({
            id: 129,
            title: 'Spirited Away',
            original_title: '千と千尋の神隠し',
            overview: 'English overview',
            release_date: '2001-07-20',
            original_language: 'ja',
            production_countries: [{ iso_3166_1: 'JP', name: 'Japan' }],
            translations: {
              translations: [
                {
                  iso_3166_1: 'JP',
                  iso_639_1: 'ja',
                  data: { title: '千と千尋の神隠し', overview: '日本語のあらすじ' },
                },
              ],
            },
            images: { logos: [{ file_path: '/en.png', iso_639_1: 'en', vote_average: 8 }] },
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const response = await request('/api/catalog/movies/129', cookie)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      title: '千と千尋の神隠し',
      overview: '日本語のあらすじ',
    })
    expect(airmetaReads.map((path) => path.split('?')[0])).toEqual([
      '/api/mirrors/providers',
      '/api/mirrors/tmdb/movie/129',
    ])
  })

  it('lists series seasons from one AirMeta read without enrichment or add-ons', async () => {
    const cookie = await signIn('user')
    const airmetaReads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        airmetaReads.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname === '/api/mirrors/tmdb/tv/95396') {
          return Response.json({
            id: 95396,
            name: 'Severance',
            seasons: [
              { id: 101, season_number: 1, name: 'Season 1', episode_count: 9, air_date: '2022-02-18' },
              { id: 102, season_number: 2, name: 'Season 2', episode_count: 10, air_date: '2025-01-17' },
            ],
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const response = await request('/api/catalog/series/95396/seasons?language=en-US', cookie)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [
        {
          seasonNumber: 1,
          title: 'Season 1',
          links: { self: 'https://app.test/api/catalog/series/95396/seasons/1' },
        },
        {
          seasonNumber: 2,
          title: 'Season 2',
          links: { self: 'https://app.test/api/catalog/series/95396/seasons/2' },
        },
      ],
    })
    expect(airmetaReads).toEqual(['/api/mirrors/providers', '/api/mirrors/tmdb/tv/95396?language=en-US'])
  })
})

describe('a person page is read once [spec: people/one-read]', () => {
  it('returns details and credits from one person-credits read of the metadata service', async () => {
    const cookie = await signIn('user')
    const personReads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname.startsWith('/api/mirrors/tmdb/genre/')) {
          return Response.json({ genres: [{ id: 878, name: 'Science Fiction' }] })
        }
        if (url.pathname === '/api/mirrors/tmdb/person/137427') {
          personReads.push(`${url.pathname}${url.search}`)
          return Response.json({
            id: 137427,
            name: 'Denis Villeneuve',
            biography: 'A Canadian filmmaker.',
            birthday: '1967-10-03',
            known_for_department: 'Directing',
            combined_credits: {
              cast: [
                { id: 1, media_type: 'movie', title: 'Cameo', character: 'Himself', popularity: 5, genre_ids: [] },
              ],
              crew: [
                {
                  id: 693134,
                  media_type: 'movie',
                  title: 'Dune: Part Two',
                  release_date: '2024-02-27',
                  job: 'Director',
                  popularity: 90,
                  genre_ids: [878],
                },
              ],
            },
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const response = await request('/api/catalog/people/137427?language=en-US&include=credits', cookie)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      id: 137427,
      name: 'Denis Villeneuve',
      biography: 'A Canadian filmmaker.',
      credits: [
        { kind: 'cast', role: 'Himself', media: { id: 1, title: 'Cameo' } },
        { kind: 'crew', role: 'Director', media: { id: 693134, title: 'Dune: Part Two', genres: ['Science Fiction'] } },
      ],
    })
    expect(personReads).toEqual(['/api/mirrors/tmdb/person/137427?language=en-US&append_to_response=combined_credits'])
  })
})

describe('title extras context and kept Chinese names', () => {
  it('loads a film’s extras on a cold isolate from the context core handed back, reading details once [spec: title/extras-read-once]', async () => {
    const cookie = await signIn('admin')
    const reads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        reads.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/api/mirrors/providers') {
          return Response.json({
            items: [
              { id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' },
              { id: 'omdb', name: 'OMDb', basePath: '/api/mirrors/omdb' },
              { id: 'fanart', name: 'fanart.tv', basePath: '/api/mirrors/fanart' },
            ],
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/genre/movie/list') {
          return Response.json({ genres: [{ id: 878, name: 'Science Fiction' }] })
        }
        if (url.pathname === '/api/mirrors/tmdb/movie/693134') {
          return Response.json({
            id: 693134,
            title: 'Dune: Part Two',
            original_title: 'Dune: Part Two',
            overview: 'Paul Atreides unites with the Fremen.',
            release_date: '2024-02-27',
            original_language: 'en',
            genres: [{ id: 878, name: 'Science Fiction' }],
            belongs_to_collection: { id: 726871, name: 'Dune Collection' },
            credits: {
              cast: [{ id: 1, name: 'Timothée Chalamet', character: 'Paul Atreides' }],
              crew: [{ id: 137427, name: 'Denis Villeneuve', job: 'Director' }],
            },
            external_ids: { imdb_id: 'tt15239678' },
            recommendations: {
              results: [{ id: 438631, title: 'Dune', release_date: '2021-09-15', genre_ids: [878] }],
            },
            images: { logos: [] },
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/collection/726871') {
          return Response.json({
            id: 726871,
            name: 'Dune Collection',
            parts: [
              { id: 438631, title: 'Dune', release_date: '2021-09-15', genre_ids: [878] },
              { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27', genre_ids: [878] },
            ],
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/person/137427/movie_credits') {
          return Response.json({
            crew: [{ id: 329865, title: 'Arrival', release_date: '2016-11-10', job: 'Director', popularity: 50 }],
          })
        }
        if (url.pathname.startsWith('/api/mirrors/omdb')) {
          return Response.json({
            Response: 'True',
            Title: 'Dune: Part Two',
            Ratings: [{ Source: 'Internet Movie Database', Value: '8.5/10' }],
          })
        }
        if (url.pathname.startsWith('/api/mirrors/fanart/movies/693134')) {
          return Response.json({ hdmovielogo: [{ url: 'https://assets.fanart.tv/dune.png', lang: 'en', likes: '5' }] })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const core = await request('/api/catalog/movies/693134?language=en-US', cookie)
    expect(core.status).toBe(200)
    const coreBody = (await core.json()) as Record<string, unknown>
    const extrasContext = coreBody.extrasContext
    expect(typeof extrasContext).toBe('string')

    const warm = await request('/api/catalog/movies/693134/extras?language=en-US', cookie)
    expect(warm.status).toBe(200)
    const warmBody = await warm.json()
    expect(warmBody).toMatchObject({
      collection: { id: 726871, name: 'Dune Collection' },
      directorFilms: [expect.objectContaining({ id: 329865, title: 'Arrival' })],
      externalRatings: [{ source: 'imdb', value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' }],
      logoUrl: 'https://assets.fanart.tv/dune.png',
    })

    resetTmdbTitleCoreMemo()
    reads.length = 0
    const query = new URLSearchParams({ language: 'en-US', context: String(extrasContext) })
    const cold = await request(`/api/catalog/movies/693134/extras?${query}`, cookie)
    expect(cold.status).toBe(200)
    expect(await cold.json()).toEqual(warmBody)
    const paths = reads.map((read) => read.split('?')[0])
    expect(paths).not.toContain('/api/mirrors/tmdb/movie/693134')
    expect(paths).toEqual(
      expect.arrayContaining([
        '/api/mirrors/tmdb/collection/726871',
        '/api/mirrors/tmdb/person/137427/movie_credits',
        '/api/mirrors/omdb/',
        '/api/mirrors/fanart/movies/693134',
      ]),
    )
  })

  it('loads an anime series’ original-language logo from its context without reading details again', async () => {
    const cookie = await signIn('admin')
    const reads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        reads.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname === '/api/mirrors/tmdb/tv/209867/images') {
          expect(url.searchParams.get('include_image_language')).toBe('ja')
          return Response.json({ logos: [{ file_path: '/ja.png', iso_639_1: 'ja', vote_average: 1 }] })
        }
        if (url.pathname === '/api/mirrors/tmdb/tv/209867') {
          return Response.json({
            id: 209867,
            name: '葬送的芙莉莲',
            original_name: '葬送のフリーレン',
            first_air_date: '2023-09-29',
            original_language: 'ja',
            genres: [{ id: 16, name: 'Animation' }],
            images: { logos: [{ file_path: '/en.png', iso_639_1: 'en', vote_average: 9 }] },
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const core = await request('/api/catalog/series/209867?language=zh-CN', cookie)
    expect(core.status).toBe(200)
    const coreBody = (await core.json()) as Record<string, unknown>
    const extrasContext = coreBody.extrasContext
    expect(typeof extrasContext).toBe('string')

    resetTmdbTitleCoreMemo()
    reads.length = 0
    const query = new URLSearchParams({ language: 'zh-CN', context: String(extrasContext) })
    const extras = await request(`/api/catalog/series/209867/extras?${query}`, cookie)
    expect(extras.status).toBe(200)
    expect(await extras.json()).toMatchObject({ logoUrl: 'https://image.tmdb.org/t/p/w500/ja.png' })
    expect(reads.map((read) => read.split('?')[0])).not.toContain('/api/mirrors/tmdb/tv/209867')
    expect(reads.some((read) => read.startsWith('/api/mirrors/tmdb/tv/209867/images'))).toBe(true)
  })

  it('shows a kept Chinese name in core without asking Bangumi, and extras keep it unnamed [spec: title/kept-chinese-name]', async () => {
    const cookie = await signIn('admin')
    await testLibrary().libraryCatalog.describe({
      collection: 'tvshows',
      items: [
        {
          key: seriesKey(209867),
          card: { title: 'Sousou no Frieren', details: { chineseTitle: '葬送的芙莉莲' } },
        },
      ],
    })
    const reads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        reads.push(`${url.origin}${url.pathname}${url.search}`)
        if (url.hostname === 'api.bgm.tv') {
          return Response.json({
            data: [
              {
                id: 400602,
                name: '葬送のフリーレン',
                name_cn: '葬送的芙莉莲',
                rating: { score: 9 },
                images: {},
              },
            ],
          })
        }
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname === '/api/mirrors/tmdb/tv/209867') {
          return Response.json({
            id: 209867,
            name: 'Sousou no Frieren',
            original_name: '葬送のフリーレン',
            first_air_date: '2023-09-29',
            original_language: 'ja',
            genres: [{ id: 16, name: 'Animation' }],
            images: { logos: [] },
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const enabled = await request('/api/metadata/addons/bangumi', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(enabled.status).toBe(200)
    reads.length = 0

    const core = await request('/api/catalog/series/209867?language=zh-CN', cookie)
    expect(core.status).toBe(200)
    const coreBody = (await core.json()) as Record<string, unknown>
    expect(coreBody).toMatchObject({ title: '葬送的芙莉莲' })
    expect(reads.some((read) => read.includes('bgm.tv') || read.includes('/bangumi'))).toBe(false)

    resetTmdbTitleCoreMemo()
    reads.length = 0
    const query = new URLSearchParams({ language: 'zh-CN', context: String(coreBody.extrasContext) })
    const extras = await request(`/api/catalog/series/209867/extras?${query}`, cookie)
    expect(extras.status).toBe(200)
    const extrasBody = (await extras.json()) as Record<string, unknown>
    expect(extrasBody).not.toHaveProperty('title')
  })

  it('keeps a name kept earlier on a real card when the Bangumi read fails during refresh', async () => {
    const deps = createDeps({ ...env, AIRMETA_ORIGIN: AIRMETA })
    await deps.metadataSettingsRepo.saveAddon('bangumi', { enabled: true, apiKey: null })
    const [itemId] = await testLibrary().libraryCatalog.describe({
      collection: 'tvshows',
      items: [
        {
          key: seriesKey(209867),
          card: {
            title: 'Old title',
            year: 2020,
            details: { chineseTitle: '葬送的芙莉莲', posterPath: '/old.jpg' },
          },
        },
      ],
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin === AIRMETA && url.pathname === '/api/mirrors/providers') {
          return Response.json({ items: [{ id: 'tmdb' }] })
        }
        if (url.origin === AIRMETA && url.pathname === '/api/mirrors/tmdb/tv/209867') {
          return Response.json({
            id: 209867,
            name: 'Sousou no Frieren',
            original_name: '葬送のフリーレン',
            overview: 'Refreshed overview',
            first_air_date: '2023-09-29',
            original_language: 'ja',
            status: 'Ended',
            vote_average: 8.5,
            genres: [{ id: 16, name: 'Animation' }],
            poster_path: '/new-poster.jpg',
            backdrop_path: '/new-backdrop.jpg',
            images: { logos: [{ file_path: '/logo.png', iso_639_1: 'en', vote_average: 5 }] },
          })
        }
        if (url.hostname === 'api.bgm.tv') return new Response('down', { status: 500 })
        return new Response('unexpected', { status: 404 })
      }),
    )

    await deps.mediaKinds.video.library.refresh(deps, {
      itemId: itemId as string,
      key: seriesKey(209867),
      mediaKey: 'tmdb:tv:209867',
      refreshedAt: null,
    })
    const card = (await deps.itemCards.titleCards([{ kind: 'tv', tmdbId: 209867 }])).get('tmdb:tv:209867')
    expect(card?.details.chineseTitle).toBe('葬送的芙莉莲')
    expect(card).toMatchObject({
      title: 'Sousou no Frieren',
      year: 2023,
      communityRating: 8.5,
      details: {
        chineseTitle: '葬送的芙莉莲',
        originalTitle: '葬送のフリーレン',
        overview: 'Refreshed overview',
        genres: ['Animation'],
        posterPath: 'https://image.tmdb.org/t/p/w342/new-poster.jpg',
        backdropPath: 'https://image.tmdb.org/t/p/w780/new-backdrop.jpg',
        logoPath: 'https://image.tmdb.org/t/p/w500/logo.png',
      },
    })
  })

  it('clears a kept Chinese name from another title when the library is refreshed [spec: title/wrong-name-cleared]', async () => {
    const deps = createDeps({ ...env, AIRMETA_ORIGIN: AIRMETA })
    await deps.metadataSettingsRepo.saveAddon('bangumi', { enabled: true, apiKey: null })
    const [itemId] = await testLibrary().libraryCatalog.describe({
      collection: 'tvshows',
      items: [
        {
          key: seriesKey(209867),
          card: {
            title: 'Old title',
            year: 2020,
            details: { chineseTitle: '哆啦A梦：大雄的恐龙2006', posterPath: '/old.jpg' },
          },
        },
      ],
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin === AIRMETA && url.pathname === '/api/mirrors/providers') {
          return Response.json({ items: [{ id: 'tmdb' }] })
        }
        if (url.origin === AIRMETA && url.pathname === '/api/mirrors/tmdb/tv/209867') {
          return Response.json({
            id: 209867,
            name: 'Sousou no Frieren',
            original_name: '葬送のフリーレン',
            overview: 'Refreshed overview',
            first_air_date: '2023-09-29',
            original_language: 'ja',
            status: 'Ended',
            vote_average: 8.5,
            genres: [{ id: 16, name: 'Animation' }],
            poster_path: '/new-poster.jpg',
            backdrop_path: '/new-backdrop.jpg',
            images: { logos: [] },
          })
        }
        if (url.hostname === 'api.bgm.tv') {
          return Response.json({
            data: [
              {
                id: 473,
                name: 'ドラえもん のび太の恐竜2006',
                name_cn: '哆啦A梦：大雄的恐龙2006',
                date: '2006-03-04',
                rating: { score: 7.4 },
                images: {},
              },
            ],
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    await deps.mediaKinds.video.library.refresh(deps, {
      itemId: itemId as string,
      key: seriesKey(209867),
      mediaKey: 'tmdb:tv:209867',
      refreshedAt: null,
    })
    const card = (await deps.itemCards.titleCards([{ kind: 'tv', tmdbId: 209867 }])).get('tmdb:tv:209867')
    expect(card?.details.chineseTitle).toBeNull()
    expect(card).toMatchObject({
      title: 'Sousou no Frieren',
      year: 2023,
      communityRating: 8.5,
      details: {
        originalTitle: '葬送のフリーレン',
        overview: 'Refreshed overview',
        genres: ['Animation'],
        posterPath: 'https://image.tmdb.org/t/p/w342/new-poster.jpg',
        backdropPath: 'https://image.tmdb.org/t/p/w780/new-backdrop.jpg',
      },
    })

    const cookie = await signIn('admin')
    const response = await request('/api/catalog/series/209867?language=zh-CN', cookie)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ title: 'Sousou no Frieren' })
  })

  it('answers the TMDB title for the same anime in another language or with Bangumi off', async () => {
    const cookie = await signIn('admin')
    await testLibrary().libraryCatalog.describe({
      collection: 'tvshows',
      items: [
        {
          key: seriesKey(209867),
          card: { title: 'Sousou no Frieren', details: { chineseTitle: '葬送的芙莉莲' } },
        },
      ],
    })
    const reads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        reads.push(`${url.origin}${url.pathname}${url.search}`)
        if (url.hostname === 'api.bgm.tv') return Response.json({ data: [] })
        if (url.origin !== AIRMETA) return new Response('unexpected', { status: 404 })
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname === '/api/mirrors/tmdb/tv/209867') {
          return Response.json({
            id: 209867,
            name: 'Sousou no Frieren',
            original_name: '葬送のフリーレン',
            first_air_date: '2023-09-29',
            original_language: 'ja',
            genres: [{ id: 16, name: 'Animation' }],
            images: { logos: [] },
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const enabled = await request('/api/metadata/addons/bangumi', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    })
    expect(enabled.status).toBe(200)
    reads.length = 0

    const english = await request('/api/catalog/series/209867?language=en-US', cookie)
    expect(english.status).toBe(200)
    expect(await english.json()).toMatchObject({ title: 'Sousou no Frieren' })

    const disabled = await request('/api/metadata/addons/bangumi', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(disabled.status).toBe(200)
    const chinese = await request('/api/catalog/series/209867?language=zh-CN', cookie)
    expect(chinese.status).toBe(200)
    expect(await chinese.json()).toMatchObject({ title: 'Sousou no Frieren' })
    expect(reads.some((read) => read.includes('bgm.tv') || read.includes('/bangumi'))).toBe(false)
  })
})
