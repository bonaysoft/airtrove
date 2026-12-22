import { MetadataBusyError, ResourceUpstreamError, UpstreamNotFoundError } from '@server/kernel/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTmdbMediaProvider,
  listMediaGenres,
  resetTmdbGenreLists,
  resetTmdbTitleCoreMemo,
  tmdbMediaProvider,
} from './tmdb'

afterEach(() => {
  vi.unstubAllGlobals()
  resetTmdbGenreLists()
  resetTmdbTitleCoreMemo()
})

describe('TMDB genre lists', () => {
  const airmeta = { baseUrl: 'https://airmeta.tftt.cc/api/mirrors/tmdb', language: 'en-US' }
  const genres = { genres: [{ id: 18, name: 'Drama' }] }
  const title = (id: number) => ({ id, title: `Film ${id}`, name: `Series ${id}`, genre_ids: [18] })

  function stub() {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      return Response.json(url.pathname.includes('/genre/') ? genres : title(Number(url.pathname.split('/').pop())))
    })
    vi.stubGlobal('fetch', fetch)
    const genreReads = () =>
      fetch.mock.calls.map(([input]) => new URL(input.toString())).filter((url) => url.pathname.includes('/genre/'))
    return { fetch, genreReads }
  }

  it('propagates an aborted search instead of reporting an upstream failure', async () => {
    const signal = AbortSignal.abort()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(signal.reason))

    await expect(createTmdbMediaProvider().searchPeople({ ...airmeta, signal }, 'film')).rejects.toBe(signal.reason)
  })

  it('reads each list once per address, kind and language, even when many results ask at once', async () => {
    const { genreReads } = stub()
    const provider = createTmdbMediaProvider()
    const items = await Promise.all(
      Array.from({ length: 12 }, (_, index) => provider.summary(airmeta, 'movie', index + 1)),
    )
    expect(items.every((item) => item.genres?.includes('Drama'))).toBe(true)
    await createTmdbMediaProvider().summary(airmeta, 'movie', 99)
    expect(genreReads().map((url) => `${url.pathname}?${url.searchParams}`)).toEqual([
      '/api/mirrors/tmdb/genre/movie/list?language=en-US',
    ])

    await Promise.all([
      provider.summary({ ...airmeta, language: 'zh-CN' }, 'movie', 1),
      provider.summary({ ...airmeta, language: 'zh-CN' }, 'movie', 2),
      provider.summary(airmeta, 'tv', 3),
      provider.summary({ ...airmeta, baseUrl: 'https://api.themoviedb.org/3' }, 'movie', 4),
    ])
    expect(genreReads().map((url) => `${url.origin}${url.pathname}?${url.searchParams}`)).toEqual([
      'https://airmeta.tftt.cc/api/mirrors/tmdb/genre/movie/list?language=en-US',
      'https://airmeta.tftt.cc/api/mirrors/tmdb/genre/movie/list?language=zh-CN',
      'https://airmeta.tftt.cc/api/mirrors/tmdb/genre/tv/list?language=en-US',
      'https://api.themoviedb.org/3/genre/movie/list?language=en-US',
    ])
  })

  it('shares the reads under way across every kind of call one request makes', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname.includes('/genre/')) return Response.json(genres)
      return Response.json({
        ...title(1),
        page: 1,
        total_pages: 1,
        total_results: 1,
        results: [{ ...title(1), media_type: 'movie' }],
        parts: [title(1), title(2)],
        cast: [{ ...title(1), media_type: 'movie' }],
        crew: [],
      })
    })
    vi.stubGlobal('fetch', fetch)
    const provider = createTmdbMediaProvider()
    await Promise.allSettled([
      provider.search(airmeta, 'film'),
      provider.searchPage(airmeta, { query: 'film', page: 1 } as never),
      provider.chartPage(airmeta, { kind: 'movie', chart: 'popular', page: 1 } as never),
      provider.trending(airmeta),
      provider.popular(airmeta, 'movie'),
      provider.discover(airmeta, { kind: 'movie', page: 1 } as never),
      provider.genres(airmeta, 'movie'),
      provider.summary(airmeta, 'movie', 1),
      provider.details(airmeta, 'movie', 1, 'US'),
      provider.collection(airmeta, 10),
      provider.personCredits(airmeta, 7),
    ])
    const genreReads = fetch.mock.calls
      .map(([input]) => new URL(input.toString()))
      .filter((url) => url.pathname.includes('/genre/'))
      .map((url) => `${url.pathname}?${url.searchParams}`)
    expect(genreReads.length).toBe(new Set(genreReads).size)
    expect(genreReads).toContain('/api/mirrors/tmdb/genre/movie/list?language=en-US')
  })

  it('reads a list again after a day, and after a failed read', async () => {
    const { fetch, genreReads } = stub()
    let now = 0
    fetch.mockResolvedValueOnce(new Response(null, { status: 502 }))
    await expect(listMediaGenres(airmeta, 'movie', 'en-US', () => now)).rejects.toThrow('TMDB request failed: 502')
    await listMediaGenres(airmeta, 'movie', 'en-US', () => now)
    now = 23 * 60 * 60 * 1000
    await listMediaGenres(airmeta, 'movie', 'en-US', () => now)
    expect(genreReads()).toHaveLength(2)
    now = 25 * 60 * 60 * 1000
    await listMediaGenres(airmeta, 'movie', 'en-US', () => now)
    expect(genreReads()).toHaveLength(3)
  })
})

describe('TMDB through a busy AirMeta [spec: metadata/busy-reported]', () => {
  it('turns a 429 into the busy error with its Retry-After, asking once', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '42' } }))
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://airmeta.tftt.cc/api/mirrors/tmdb', language: 'en-US' }
    await expect(tmdbMediaProvider.collection(source, 10)).rejects.toEqual(new MetadataBusyError(42))
    expect(fetch).toHaveBeenCalledOnce()
  })
})

describe('TMDB request boundaries', () => {
  it("reads a title's IMDb id from its external ids, and null when TMDB has none", async () => {
    const fetch = vi.fn(async (input: string | URL) =>
      Response.json(input.toString().includes('/movie/550/') ? { imdb_id: 'tt0137523' } : { imdb_id: '' }),
    )
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' }

    await expect(tmdbMediaProvider.imdbId(source, 'movie', 550)).resolves.toBe('tt0137523')
    await expect(tmdbMediaProvider.imdbId(source, 'tv', 1399)).resolves.toBeNull()
    expect(fetch.mock.calls.map(([url]) => url.toString())).toEqual([
      'https://api.themoviedb.org/3/movie/550/external_ids',
      'https://api.themoviedb.org/3/tv/1399/external_ids',
    ])
  })

  it('finds the film or series of an IMDb id, titled in English', async () => {
    const answers: Record<string, unknown> = {
      tt1727587: {
        movie_results: [{ id: 45745, title: 'Sintel', original_title: 'Sintel', release_date: '2010-09-27' }],
      },
      tt0944947: {
        movie_results: [],
        tv_results: [
          { id: 1399, name: 'Game of Thrones', original_name: 'Game of Thrones', first_air_date: '2011-04-17' },
        ],
      },
      tt0000001: { movie_results: [{ id: 7, original_title: 'Le Film' }] },
      tt0000002: { tv_results: [{ id: 8, original_name: 'La Série' }] },
      tt0000000: { movie_results: [], tv_results: [] },
    }
    const fetch = vi.fn(async (input: string | URL) => {
      const id = new URL(input.toString()).pathname.split('/').pop() as string
      return Response.json(answers[id])
    })
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'zh-CN' }

    await expect(tmdbMediaProvider.findByImdbId(source, 'tt1727587')).resolves.toEqual({
      kind: 'movie',
      tmdbId: 45745,
      title: 'Sintel',
      originalTitle: 'Sintel',
      year: '2010',
    })
    await expect(tmdbMediaProvider.findByImdbId(source, 'tt0944947')).resolves.toEqual({
      kind: 'tv',
      tmdbId: 1399,
      title: 'Game of Thrones',
      originalTitle: 'Game of Thrones',
      year: '2011',
    })
    await expect(tmdbMediaProvider.findByImdbId(source, 'tt0000001')).resolves.toMatchObject({
      title: 'Le Film',
      year: null,
    })
    await expect(tmdbMediaProvider.findByImdbId(source, 'tt0000002')).resolves.toMatchObject({
      kind: 'tv',
      title: 'La Série',
      year: null,
    })
    await expect(tmdbMediaProvider.findByImdbId(source, 'tt0000000')).resolves.toBeNull()
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      'https://api.themoviedb.org/3/find/tt1727587?external_source=imdb_id&language=en-US',
    )
  })

  it('reads every page of a public TMDB list, and null for a list TMDB does not know', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname.endsWith('/list/404')) return new Response(null, { status: 404 })
      if (url.pathname.endsWith('/list/500')) return new Response(null, { status: 500 })
      const page = Number(url.searchParams.get('page'))
      return Response.json({
        name: 'Best of 2020',
        total_pages: 2,
        items:
          page === 1
            ? [
                { id: 550, media_type: 'movie' },
                { id: 3, media_type: 'person' },
              ]
            : [{ id: 1399, media_type: 'tv' }],
      })
    })
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' }

    await expect(tmdbMediaProvider.list(source, '42')).resolves.toEqual({
      name: 'Best of 2020',
      items: [
        { kind: 'movie', tmdbId: 550 },
        { kind: 'tv', tmdbId: 1399 },
      ],
    })
    expect(fetch.mock.calls.map(([url]) => url.toString())).toEqual([
      'https://api.themoviedb.org/3/list/42?page=1',
      'https://api.themoviedb.org/3/list/42?page=2',
    ])
    await expect(tmdbMediaProvider.list(source, '404')).resolves.toBeNull()
    await expect(tmdbMediaProvider.list(source, '500')).rejects.toThrow('TMDB request failed: 500')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline')
      }),
    )
    await expect(tmdbMediaProvider.list(source, '42')).rejects.toThrow('TMDB request failed.')
  })

  it('applies a timeout signal to metadata and genre requests', async () => {
    const fetch = vi.fn(async (input: string | URL, _init?: RequestInit) => {
      const url = input.toString()
      return Response.json(url.includes('/genre/') ? { genres: [] } : { results: [] })
    })
    vi.stubGlobal('fetch', fetch)

    await expect(
      tmdbMediaProvider.search(
        { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' },
        'Dune',
      ),
    ).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [, init] of fetch.mock.calls) expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('applies a timeout signal to health probes of TMDB itself and of the cloud mirror', async () => {
    const fetch = vi.fn(async () => Response.json({}))
    vi.stubGlobal('fetch', fetch)

    await tmdbMediaProvider.probe({
      baseUrl: 'https://api.themoviedb.org/3',
      auth: { apiKey: 'tmdb-key' },
      language: 'en-US',
    })
    expect(fetch).toHaveBeenCalledWith(
      'https://api.themoviedb.org/3/configuration',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tmdb-key' }),
        signal: expect.any(AbortSignal),
      }),
    )

    await tmdbMediaProvider.probe({ baseUrl: 'https://cloud.app.test/api/mirrors/tmdb', language: 'en-US' })
    const [managedUrl, managedInit] = fetch.mock.calls[1] as unknown as [string, RequestInit]
    expect(managedUrl).toBe('https://cloud.app.test/api/mirrors/tmdb/configuration')
    expect((managedInit.headers as Record<string, string>).Authorization).toBeUndefined()
  })

  it('routes proxy connection metadata requests to the configured cloud base URL without Authorization header', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = input.toString()
      return Response.json(url.includes('/genre/') ? { genres: [] } : { results: [] })
    })
    vi.stubGlobal('fetch', fetch)

    await expect(
      tmdbMediaProvider.search({ baseUrl: 'https://cloud.app.test/tmdb/3', language: 'en-US' }, 'Dune'),
    ).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetch.mock.calls as unknown as Array<[URL, RequestInit]>) {
      expect(url.toString().startsWith('https://cloud.app.test/tmdb/3/')).toBe(true)
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined()
    }
  })

  it('rejects unsuccessful metadata responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 })),
    )
    await expect(
      tmdbMediaProvider.search(
        { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' },
        'Dune',
      ),
    ).rejects.toThrow('TMDB request failed: 503')
  })

  it('projects a distinct English translation from movie details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (input.toString().includes('/genre/')) return Response.json({ genres: [] })
        return Response.json({
          id: 1,
          title: '本地标题',
          original_title: '原始标题',
          original_language: 'zh',
          overview: '',
          release_date: '2024-01-01',
          translations: { translations: [{ iso_639_1: 'en', data: { title: 'English Title' } }] },
        })
      }),
    )

    await expect(
      tmdbMediaProvider.details(
        { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'zh-CN' },
        'movie',
        1,
        'US',
      ),
    ).resolves.toMatchObject({
      originalTitle: '原始标题',
      englishTitle: 'English Title',
    })
  })

  it('reads a film series with every part oldest first, and null for one TMDB does not know [spec: collections/parts-in-order]', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = input.toString()
      if (url.includes('/genre/')) return Response.json({ genres: [{ id: 878, name: '科幻' }] })
      if (url.includes('/collection/404')) return new Response('gone', { status: 404 })
      if (url.includes('/collection/500')) return new Response('down', { status: 500 })
      if (url.includes('/collection/1')) return Response.json({ id: 1 })
      return Response.json({
        id: 726871,
        name: '沙丘（系列）',
        overview: '沙丘系列',
        poster_path: '/dune.jpg',
        backdrop_path: '/dune-bd.jpg',
        parts: [
          { id: 1170608, title: '沙丘3', release_date: '' },
          { id: 693134, title: '沙丘2', release_date: '2024-02-27', genre_ids: [878] },
          { id: 438631, title: '沙丘', release_date: '2021-09-15' },
          { id: 0, title: 'Broken' },
        ],
      })
    })
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3/', auth: { apiKey: 'tmdb-key' }, language: 'zh-CN' }

    const collection = await tmdbMediaProvider.collection(source, 726871)
    expect(fetch.mock.calls[0]?.[0].toString()).toBe('https://api.themoviedb.org/3/collection/726871?language=zh-CN')
    expect(collection).toMatchObject({
      id: 726871,
      name: '沙丘（系列）',
      overview: '沙丘系列',
      posterUrl: 'https://image.tmdb.org/t/p/w342/dune.jpg',
      backdropUrl: 'https://image.tmdb.org/t/p/original/dune-bd.jpg',
    })
    expect(collection?.parts.map((part) => [part.media.id, part.releaseDate])).toEqual([
      [438631, '2021-09-15'],
      [693134, '2024-02-27'],
      [1170608, null],
    ])
    expect(collection?.parts[1]?.media.genres).toEqual(['科幻'])

    await expect(tmdbMediaProvider.collection(source, 404)).resolves.toBeNull()
    await expect(tmdbMediaProvider.collection(source, 1)).resolves.toBeNull()
    await expect(tmdbMediaProvider.collection(source, 500)).rejects.toThrow('TMDB request failed: 500')
    fetch.mockRejectedValueOnce(new TypeError('network down'))
    await expect(tmdbMediaProvider.collection(source, 726871)).rejects.toThrow('TMDB request failed.')
  })

  it('carries the collection, the director’s other films and the logo in the reader’s language [spec: title/details-extras]', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = input.toString()
      if (url.includes('/genre/')) return Response.json({ genres: [] })
      if (url.includes('/collection/726871')) {
        return Response.json({
          id: 726871,
          name: 'Dune Collection',
          parts: [
            { id: 1170608, title: 'Dune: Part Three', release_date: '' },
            { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27' },
            { id: 438631, title: 'Dune', release_date: '2021-09-15' },
          ],
        })
      }
      if (url.includes('/person/137427/movie_credits')) {
        return Response.json({
          crew: [
            { id: 329865, title: 'Arrival', release_date: '2016-11-10', job: 'Director', popularity: 30 },
            { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27', job: 'Director', popularity: 90 },
            { id: 335984, title: 'Blade Runner 2049', release_date: '2017-10-04', job: 'Director', popularity: 50 },
            { id: 1, title: 'Produced Only', release_date: '2010-01-01', job: 'Producer', popularity: 99 },
            { id: 335984, title: 'Blade Runner 2049', release_date: '2017-10-04', job: 'Director', popularity: 50 },
          ],
        })
      }
      return Response.json({
        id: 693134,
        title: '沙丘2',
        original_title: 'Dune: Part Two',
        release_date: '2024-02-27',
        release_dates: {
          results: [
            {
              iso_3166_1: 'US',
              release_dates: [
                { type: 3, release_date: '2024-03-01T00:00:00.000Z' },
                { type: 4, release_date: '2024-04-16T00:00:00.000Z' },
              ],
            },
          ],
        },
        belongs_to_collection: { id: 726871, name: 'Dune Collection' },
        credits: { crew: [{ id: 137427, name: 'Denis Villeneuve', job: 'Director' }] },
        images: {
          logos: [
            { file_path: '/en.png', iso_639_1: 'en', vote_average: 9 },
            { file_path: '/zh.png', iso_639_1: 'zh', vote_average: 2 },
          ],
          posters: [
            { file_path: '/poster-zh.jpg', iso_639_1: 'zh', vote_average: 9 },
            { file_path: '/poster-none.jpg', iso_639_1: null, vote_average: 4 },
            { file_path: '/poster-en.jpg', iso_639_1: 'en', vote_average: 5 },
          ],
        },
        original_language: 'en',
        poster_path: '/poster-zh.jpg',
      })
    })
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'zh-CN' }

    const details = await tmdbMediaProvider.details(source, 'movie', 693134, 'US')
    expect(details.directorId).toBe(137427)
    expect(details.logoUrl).toMatch(/\/w500\/zh\.png$/)
    expect(details.posterUrl).toMatch(/poster-zh\.jpg$/)
    expect(details.collection).toBeNull()
    expect(details.directorFilms).toEqual([])
    expect(fetch.mock.calls.some(([input]) => input.toString().includes('/collection/'))).toBe(false)
    expect(fetch.mock.calls.some(([input]) => input.toString().includes('/movie_credits'))).toBe(false)

    const movieReadsBeforeExtras = fetch.mock.calls.filter(([input]) =>
      input.toString().includes('/movie/693134'),
    ).length
    const extras = await tmdbMediaProvider.titleExtras(source, 'movie', 693134)
    expect(fetch.mock.calls.filter(([input]) => input.toString().includes('/movie/693134')).length).toBe(
      movieReadsBeforeExtras,
    )
    expect(extras.collection?.name).toBe('Dune Collection')
    expect(extras.collection?.parts.map((part) => part.id)).toEqual([438631, 693134, 1170608])
    expect(extras.directorFilms.map((film) => film.id)).toEqual([335984, 329865])

    const facts = await createTmdbMediaProvider().titleFacts(source, 'movie', 693134)
    expect(facts).toMatchObject({ id: 693134, collectionId: 726871, directorId: 137427 })
    expect(facts.releases).toEqual([
      { date: '2024-03-01', release: 'theatrical' },
      { date: '2024-04-16', release: 'digital' },
    ])
    expect(fetch.mock.calls.filter(([input]) => input.toString().includes('/movie/693134')).length).toBe(
      movieReadsBeforeExtras,
    )
    resetTmdbTitleCoreMemo()
    await expect(tmdbMediaProvider.titleFacts(source, 'movie', 693134)).resolves.toMatchObject({
      collectionId: 726871,
    })
    expect(fetch.mock.calls.filter(([input]) => input.toString().includes('/movie/693134')).length).toBe(
      movieReadsBeforeExtras + 1,
    )

    const original = await tmdbMediaProvider.details({ ...source, localizedArtwork: false }, 'movie', 693134, 'US')
    expect(original.logoUrl).toMatch(/\/w500\/en\.png$/)
    expect(original.posterUrl).toMatch(/\/w342\/poster-en\.jpg$/)

    resetTmdbTitleCoreMemo()
    fetch.mockImplementation(async (input: string | URL) => {
      const url = input.toString()
      if (url.includes('/collection/') || url.includes('/movie_credits')) return new Response(null, { status: 404 })
      if (url.includes('/genre/')) return Response.json({ genres: [] })
      return Response.json({
        id: 693134,
        title: 'Dune: Part Two',
        release_date: '2024-02-27',
        belongs_to_collection: { id: 726871, name: 'Dune Collection' },
        credits: { crew: [{ id: 137427, name: 'Denis Villeneuve', job: 'Director' }] },
      })
    })
    await expect(tmdbMediaProvider.details(source, 'movie', 693134, 'US')).resolves.toMatchObject({
      collection: null,
      directorFilms: [],
      logoUrl: null,
    })
    await expect(tmdbMediaProvider.titleExtras(source, 'movie', 693134)).resolves.toMatchObject({
      collection: null,
      directorFilms: [],
      logoUrl: null,
    })
  })

  it('carries a film’s release year in its core facts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          id: 693134,
          title: 'Dune: Part Two',
          original_title: 'Dune: Part Two',
          release_date: '2024-02-27',
          original_language: 'en',
        }),
      ),
    )
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' }
    await expect(createTmdbMediaProvider().titleFacts(source, 'movie', 693134)).resolves.toMatchObject({
      releaseYear: '2024',
    })
  })

  it('builds a film’s collection from the facts handed to the factory provider without reading details', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname.endsWith('/collection/726871')) {
        return Response.json({
          id: 726871,
          name: 'Dune Collection',
          parts: [
            { id: 438631, title: 'Dune', release_date: '2021-09-15' },
            { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27' },
          ],
        })
      }
      if (url.pathname.endsWith('/genre/movie/list')) return Response.json({ genres: [] })
      return new Response('unexpected', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' }
    const facts = {
      kind: 'movie' as const,
      id: 693134,
      title: 'Dune: Part Two',
      originalTitle: 'Dune: Part Two',
      language: 'EN',
      originalLanguageCode: 'en',
      genres: ['Science Fiction'],
      ids: { tmdb: '693134', imdb: 'tt15239678', tvdb: null },
      collectionId: 726871,
      directorId: null,
      logoUrl: 'https://image.tmdb.org/t/p/w500/en.png',
      hasPreferredLogo: true,
    }

    const extras = await createTmdbMediaProvider().titleExtras(source, 'movie', 693134, facts)
    expect(extras.facts).toEqual(facts)
    expect(extras.collection).toMatchObject({
      id: 726871,
      name: 'Dune Collection',
      parts: [
        expect.objectContaining({ id: 438631, title: 'Dune' }),
        expect.objectContaining({ id: 693134, title: 'Dune: Part Two' }),
      ],
    })
    const requested = fetch.mock.calls.map(([input]) => new URL(input.toString()).pathname)
    expect(requested).toContain('/3/collection/726871')
    expect(requested.some((path) => path.includes('/movie/693134'))).toBe(false)
  })

  it('derives original-language title, overview, tagline and homepage from translations in one read', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        id: 129,
        title: 'Spirited Away',
        original_title: '千と千尋の神隠し',
        overview: 'English overview',
        tagline: 'English tagline',
        homepage: 'https://english.example.test',
        release_date: '2001-07-20',
        original_language: 'ja',
        production_countries: [{ iso_3166_1: 'JP', name: 'Japan' }],
        translations: {
          translations: [
            {
              iso_3166_1: 'JP',
              iso_639_1: 'ja',
              data: {
                title: '千と千尋の神隠し',
                overview: '日本語のあらすじ',
                tagline: 'トンネルのむこうは、不思議の町でした。',
                homepage: 'https://ghibli.example.test',
              },
            },
          ],
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const source = {
      baseUrl: 'https://api.themoviedb.org/3',
      auth: { apiKey: 'tmdb-key' },
      language: 'en-US',
      originalLanguage: true,
    }

    const details = await tmdbMediaProvider.details(source, 'movie', 129, 'US')
    expect(details).toMatchObject({
      title: '千と千尋の神隠し',
      overview: '日本語のあらすじ',
      tagline: 'トンネルのむこうは、不思議の町でした。',
      homepage: 'https://ghibli.example.test',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('lists series seasons from a single TMDB read without append_to_response or genres', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        id: 95396,
        seasons: [
          { id: 2, season_number: 2, name: 'Season 2', episode_count: 10 },
          { id: 1, season_number: 1, name: 'Season 1', episode_count: 9 },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' }

    const seasons = await tmdbMediaProvider.seasons(source, 95396)
    expect(seasons.map((season) => season.seasonNumber)).toEqual([1, 2])
    expect(fetch).toHaveBeenCalledTimes(1)
    const url = new URL(String((fetch.mock.calls[0] as unknown[])[0]))
    expect(url.pathname).toBe('/3/tv/95396')
    expect(url.searchParams.has('append_to_response')).toBe(false)
  })

  it('falls back to the original-language logo in extras when none is in the display language', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname.includes('/genre/')) return Response.json({ genres: [] })
      if (url.pathname.endsWith('/tv/209867/images')) {
        expect(url.searchParams.get('include_image_language')).toBe('ja')
        return Response.json({ logos: [{ file_path: '/ja.png', iso_639_1: 'ja', vote_average: 1 }] })
      }
      return Response.json({
        id: 209867,
        name: '葬送的芙莉莲',
        first_air_date: '2023-09-29',
        original_language: 'ja',
        images: { logos: [{ file_path: '/en.png', iso_639_1: 'en', vote_average: 9 }] },
      })
    })
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'zh-CN' }

    const details = await tmdbMediaProvider.details(source, 'tv', 209867, 'US')
    expect(details.logoUrl).toMatch(/\/w500\/en\.png$/)
    expect(fetch.mock.calls.some(([input]) => input.toString().includes('/images'))).toBe(false)

    const extras = await tmdbMediaProvider.titleExtras(source, 'tv', 209867)
    expect(extras.logoUrl).toMatch(/\/w500\/ja\.png$/)

    resetTmdbTitleCoreMemo()
    const coldExtras = await tmdbMediaProvider.titleExtras(source, 'tv', 209867)
    expect(coldExtras.logoUrl).toMatch(/\/w500\/ja\.png$/)

    resetTmdbTitleCoreMemo()
    fetch.mockClear()
    fetch.mockImplementation(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname.includes('/genre/')) return Response.json({ genres: [] })
      return Response.json({
        id: 209867,
        name: '葬送的芙莉莲',
        original_language: 'ja',
        images: { logos: [{ file_path: '/zh.png', iso_639_1: 'zh', vote_average: 1 }] },
      })
    })
    expect((await tmdbMediaProvider.details(source, 'tv', 209867, 'US')).logoUrl).toMatch(/\/w500\/zh\.png$/)
    expect((await tmdbMediaProvider.titleExtras(source, 'tv', 209867)).logoUrl).toBeNull()
    expect(fetch.mock.calls.some(([input]) => input.toString().includes('/images'))).toBe(false)

    resetTmdbTitleCoreMemo()
    fetch.mockImplementation(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname.includes('/genre/')) return Response.json({ genres: [] })
      if (url.pathname.endsWith('/images')) return new Response(null, { status: 500 })
      return Response.json({
        id: 209867,
        name: '葬送的芙莉莲',
        original_language: 'ja',
        images: { logos: [{ file_path: '/en.png', iso_639_1: 'en', vote_average: 9 }] },
      })
    })
    expect((await tmdbMediaProvider.details(source, 'tv', 209867, 'US')).logoUrl).toMatch(/\/w500\/en\.png$/)
    expect((await tmdbMediaProvider.titleExtras(source, 'tv', 209867)).logoUrl).toBeNull()
  })

  it('supports proxy base URL across catalog, chart, discovery, summary, season, and person endpoints', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = input.toString()
      if (url.includes('/genre/')) return Response.json({ genres: [{ id: 18, name: 'Drama' }] })
      if (url.includes('/season/1')) {
        return Response.json({ id: 10, season_number: 1, name: 'Season 1', episodes: [] })
      }
      if (url.includes('/person/7')) {
        return Response.json({ id: 7, name: 'Actor Name', combined_credits: { cast: [] } })
      }
      if (url.includes('/movie/42')) {
        return Response.json({ id: 42, title: 'Answer', original_title: 'Answer', release_date: '2025-01-01' })
      }
      return Response.json({
        page: 1,
        total_pages: 1,
        total_results: 1,
        results: [{ id: 42, media_type: 'movie', title: 'Answer', release_date: '2025-01-01', genre_ids: [18] }],
      })
    })
    vi.stubGlobal('fetch', fetch)

    const managed = { baseUrl: 'https://cloud.app.test/tmdb/3', language: 'en-US' }
    await expect(
      tmdbMediaProvider.searchPage(managed, { query: 'Answer', page: 1, kind: 'movie' }),
    ).resolves.toMatchObject({
      page: 1,
    })
    await expect(
      tmdbMediaProvider.chartPage(managed, { chart: 'trending', period: 'day', page: 1 }),
    ).resolves.toMatchObject({ page: 1 })
    await expect(tmdbMediaProvider.trending(managed)).resolves.toHaveLength(1)
    await expect(tmdbMediaProvider.popular(managed, 'movie')).resolves.toHaveLength(1)
    await expect(tmdbMediaProvider.discover(managed, { kind: 'movie', page: 1 })).resolves.toMatchObject({ page: 1 })
    await expect(tmdbMediaProvider.summary(managed, 'movie', 42)).resolves.toMatchObject({ id: 42 })
    await expect(tmdbMediaProvider.season(managed, 9, 1)).resolves.toMatchObject({ seasonNumber: 1 })
    await expect(tmdbMediaProvider.personCredits(managed, 7)).resolves.toMatchObject({
      person: { id: 7, name: 'Actor Name' },
    })
  })
})

describe('TMDB people', () => {
  it('splits a person into acting and directing credits, each title once', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = input.toString()
        if (url.includes('/genre/')) return Response.json({ genres: [] })
        return Response.json({
          id: 7,
          name: 'Director Actor',
          known_for_department: 'Directing',
          combined_credits: {
            cast: [
              { id: 1, media_type: 'movie', title: 'Cameo', character: ' Himself ', popularity: 2 },
              { id: 2, media_type: 'tv', name: 'Show', character: 'Host', popularity: 9 },
              { id: 2, media_type: 'tv', name: 'Show', character: 'Host', popularity: 9 },
              { id: 3, media_type: 'person', name: 'Not a title' },
            ],
            crew: [
              { id: 10, media_type: 'movie', title: 'Feature', job: 'Director', popularity: 5 },
              { id: 11, media_type: 'movie', title: 'Written', job: 'Writer', popularity: 50 },
              { id: 12, media_type: 'movie', title: 'Later', job: 'Director', popularity: 8 },
            ],
          },
        })
      }),
    )
    const result = await tmdbMediaProvider.personCredits({ baseUrl: '', language: 'en-US' }, 7)
    expect(result.credits.map((credit) => [credit.kind, credit.media.id, credit.role])).toEqual([
      ['cast', 2, 'Host'],
      ['cast', 1, 'Himself'],
      ['crew', 12, 'Director'],
      ['crew', 10, 'Director'],
    ])
  })

  it('finds people by name with what they are known for', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        results: [
          {
            id: 137427,
            name: 'Denis Villeneuve',
            known_for_department: 'Directing',
            profile_path: '/dv.jpg',
            known_for: [{ title: 'Dune' }, { name: 'Show' }, {}],
          },
          { name: 'No id' },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(tmdbMediaProvider.searchPeople({ baseUrl: '', language: 'zh-CN' }, 'villeneuve')).resolves.toEqual([
      {
        id: 137427,
        name: 'Denis Villeneuve',
        knownForDepartment: 'Directing',
        portraitUrl: 'https://image.tmdb.org/t/p/w185/dv.jpg',
        knownFor: ['Dune', 'Show'],
      },
    ])
    const url = new URL(String((fetch.mock.calls[0] as unknown[])[0]))
    expect(url.pathname).toBe('/3/search/person')
    expect(url.searchParams.get('language')).toBe('zh-CN')
  })
})

describe('TMDB discovery charts', () => {
  it('asks a rating chart for enough votes and a newest chart for what is already out', async () => {
    const fetch = vi.fn(async (input: string | URL) =>
      Response.json(
        input.toString().includes('/genre/')
          ? { genres: [] }
          : { page: 1, total_pages: 1, total_results: 0, results: [] },
      ),
    )
    vi.stubGlobal('fetch', fetch)
    const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'en-US' }
    const today = new Date().toISOString().slice(0, 10)

    await tmdbMediaProvider.discover(source, { kind: 'movie', page: 1, sortBy: 'vote_average.desc' })
    await tmdbMediaProvider.discover(source, { kind: 'movie', page: 1, sortBy: 'primary_release_date.desc' })
    await tmdbMediaProvider.discover(source, { kind: 'tv', page: 1, sortBy: 'first_air_date.desc', genreId: 16 })
    const [rating, films, series] = fetch.mock.calls
      .map(([url]) => new URL(url.toString()))
      .filter((url) => url.pathname.includes('/discover/'))
      .map((url) => url.searchParams)
    expect(rating?.get('vote_count.gte')).toBe('200')
    expect(films?.get('primary_release_date.lte')).toBe(today)
    expect(series?.get('first_air_date.lte')).toBe(today)
    expect(series?.get('with_genres')).toBe('16')
    expect(series?.has('vote_count.gte')).toBe(false)
  })
})

describe('TMDB release schedule', () => {
  const source = { baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'tmdb-key' }, language: 'zh-CN' }
  const december = { from: '2026-12-01', to: '2026-12-31' }

  it('reads the earliest theatrical, digital and physical release in the default region', async () => {
    const fetch = vi.fn(async (_input: string | URL, _init?: RequestInit) =>
      Response.json({
        id: 101,
        title: '沙丘3',
        poster_path: '/dune.jpg',
        release_date: '2026-12-10',
        release_dates: {
          results: [
            { iso_3166_1: 'CN', release_dates: [{ type: 3, release_date: '2026-12-01T00:00:00.000Z' }] },
            {
              iso_3166_1: 'US',
              release_dates: [
                { type: 1, release_date: '2026-11-20T00:00:00.000Z' },
                { type: 3, release_date: '2026-12-18T00:00:00.000Z' },
                { type: 2, release_date: '2026-12-11T00:00:00.000Z' },
                { type: 4, release_date: '2027-01-30T00:00:00.000Z' },
                { type: 5 },
                { type: 6, release_date: '2027-03-01T00:00:00.000Z' },
              ],
            },
          ],
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)

    await expect(tmdbMediaProvider.schedule(source, 'movie', 101, december)).resolves.toEqual({
      title: '沙丘3',
      posterUrl: 'https://image.tmdb.org/t/p/w154/dune.jpg',
      animation: false,
      releases: [
        { date: '2026-12-11', release: 'theatrical' },
        { date: '2027-01-30', release: 'digital' },
      ],
      episodes: [],
      externalIds: null,
    })
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit & { cf?: unknown }]
    expect(url.toString()).toBe(
      'https://api.themoviedb.org/3/movie/101?language=zh-CN&append_to_response=release_dates',
    )
    expect(init.cf).toBeUndefined()
  })

  it('places a film without regional dates on its primary release date', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 102, title: 'Indie', poster_path: null, release_date: '2026-12-05' })),
    )
    await expect(tmdbMediaProvider.schedule(source, 'movie', 102, december)).resolves.toMatchObject({
      posterUrl: null,
      releases: [{ date: '2026-12-05', release: 'theatrical' }],
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 103, title: 'Undated' })),
    )
    await expect(tmdbMediaProvider.schedule(source, 'movie', 103, december)).resolves.toMatchObject({ releases: [] })
  })

  it('reads only the seasons that can overlap the range, with finales and animation marked', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (!url.searchParams.has('append_to_response')) {
        return Response.json({
          id: 201,
          name: '辛普森一家',
          poster_path: '/simpsons.jpg',
          genres: [{ id: 16, name: '动画' }, { id: 35 }],
          seasons: [
            { season_number: 0, air_date: '2000-01-01' },
            { season_number: 36, air_date: '2025-09-28' },
            { season_number: 38, air_date: null },
            { season_number: 37, air_date: '2026-09-27' },
            { season_number: 35, air_date: '2024-09-29' },
          ],
        })
      }
      expect(url.searchParams.get('append_to_response')).toBe('season/37,external_ids')
      return Response.json({
        external_ids: { imdb_id: 'tt0096697', tvdb_id: 71663 },
        'season/37': {
          episodes: [
            { episode_number: 9, air_date: '2026-11-29', name: 'Before' },
            { episode_number: 10, air_date: '2026-12-15', name: ' ' },
            { episode_number: 11, air_date: '2026-12-22', name: 'Finale', episode_type: 'finale' },
            { episode_number: 12, air_date: null },
          ],
        },
      })
    })
    vi.stubGlobal('fetch', fetch)

    await expect(tmdbMediaProvider.schedule(source, 'tv', 201, december)).resolves.toEqual({
      title: '辛普森一家',
      posterUrl: 'https://image.tmdb.org/t/p/w154/simpsons.jpg',
      animation: true,
      releases: [],
      episodes: [
        { date: '2026-11-29', seasonNumber: 37, episodeNumber: 9, episodeTitle: 'Before', seasonFinale: false },
        { date: '2026-12-15', seasonNumber: 37, episodeNumber: 10, episodeTitle: null, seasonFinale: false },
        { date: '2026-12-22', seasonNumber: 37, episodeNumber: 11, episodeTitle: 'Finale', seasonFinale: true },
      ],
      externalIds: { tvdb: 71663, imdb: 'tt0096697' },
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('skips the season request when no season overlaps and rejects incomplete responses', async () => {
    const ended = vi.fn(async () =>
      Response.json({ id: 202, name: 'Upcoming', seasons: [{ season_number: 1, air_date: '2027-03-01' }] }),
    )
    vi.stubGlobal('fetch', ended)
    await expect(tmdbMediaProvider.schedule(source, 'tv', 202, december)).resolves.toMatchObject({
      animation: false,
      episodes: [],
    })
    expect(ended).toHaveBeenCalledTimes(1)

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) =>
        new URL(input.toString()).searchParams.has('append_to_response')
          ? Response.json({})
          : Response.json({ id: 203, name: 'Broken', seasons: [{ season_number: 1, air_date: '2026-10-01' }] }),
      ),
    )
    await expect(tmdbMediaProvider.schedule(source, 'tv', 203, december)).rejects.toThrow(
      'TMDB response is missing season 1.',
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 204 })),
    )
    await expect(tmdbMediaProvider.schedule(source, 'tv', 204, december)).rejects.toThrow(
      'TMDB schedule response is missing the title.',
    )
  })

  it('skips the season request for an ended series whose last_air_date precedes the range', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        id: 205,
        name: 'Old Ended Show',
        status: 'Ended',
        last_air_date: '2018-07-01',
        next_episode_to_air: null,
        seasons: [{ season_number: 1, air_date: '2018-05-01' }],
      }),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(tmdbMediaProvider.schedule(source, 'tv', 205, december)).resolves.toMatchObject({
      title: 'Old Ended Show',
      episodes: [],
      ended: true,
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('batches TMDB schedule reads through AirMeta /api/lookup/batch-reads when using the proxy source', async () => {
    const batch = vi
      .fn()
      .mockResolvedValueOnce([
        {
          status: 200,
          body: {
            id: 101,
            title: 'Batched Film',
            release_dates: {
              results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-12-11' }] }],
            },
          },
        },
        {
          status: 200,
          body: {
            id: 201,
            name: 'Batched Active Show',
            seasons: [{ season_number: 1, air_date: '2026-11-01' }],
          },
        },
        {
          status: 200,
          body: {
            id: 205,
            name: 'Batched Ended Show',
            status: 'Ended',
            last_air_date: '2019-01-01',
            next_episode_to_air: null,
            seasons: [{ season_number: 1, air_date: '2018-01-01' }],
          },
        },
        { status: 404, body: null },
        {
          status: 200,
          body: { id: 202, name: 'Unavailable Season', seasons: [{ season_number: 1, air_date: '2026-11-01' }] },
        },
      ])
      .mockResolvedValueOnce([
        {
          status: 200,
          body: {
            external_ids: { tvdb_id: 123, imdb_id: null },
            'season/1': { episodes: [{ episode_number: 3, air_date: '2026-12-10', name: 'Ep 3' }] },
          },
        },
        { status: 502, body: null },
      ])
    const provider = createTmdbMediaProvider({
      baseUrl: (id) => `https://airmeta.test/api/mirrors/${id}`,
      providers: async () => ['tmdb'],
      batch,
    })
    const managed = { baseUrl: 'https://airmeta.test/api/mirrors/tmdb', language: 'en-US' }
    const results = await provider.schedules?.(managed, [
      { kind: 'movie', id: 101, range: december },
      { kind: 'tv', id: 201, range: december },
      { kind: 'tv', id: 205, range: december },
      { kind: 'movie', id: 404, range: december },
      { kind: 'tv', id: 202, range: december },
    ])
    expect(batch).toHaveBeenCalledTimes(2)
    expect(batch.mock.calls[1]?.[0]).toHaveLength(2)
    expect(results?.[0]).toMatchObject({ status: 'fulfilled', value: { title: 'Batched Film' } })
    expect(results?.[1]).toMatchObject({
      status: 'fulfilled',
      value: { title: 'Batched Active Show', episodes: [{ date: '2026-12-10', seasonNumber: 1, episodeNumber: 3 }] },
    })
    expect(results?.[2]).toMatchObject({
      status: 'fulfilled',
      value: { title: 'Batched Ended Show', episodes: [], ended: true },
    })
    expect(results?.[3]?.status).toBe('rejected')
    expect((results?.[3] as PromiseRejectedResult).reason).toBeInstanceOf(UpstreamNotFoundError)
    expect(results?.[4]).toMatchObject({
      status: 'rejected',
      reason: new ResourceUpstreamError('TMDB request failed: 502'),
    })
  })

  it('stops batched schedule reads on AirMeta 429 and rejects with MetadataBusyError', async () => {
    const batch = vi.fn().mockResolvedValueOnce([
      {
        status: 200,
        body: {
          id: 201,
          name: 'Show',
          seasons: [{ season_number: 1, air_date: '2026-11-01' }],
        },
      },
      ...Array.from({ length: 49 }, () => ({ status: 429, body: null, retryAfterSeconds: 75 })),
    ])
    const provider = createTmdbMediaProvider({
      baseUrl: (id) => `https://airmeta.test/api/mirrors/${id}`,
      providers: async () => ['tmdb'],
      batch,
    })
    const managed = { baseUrl: 'https://airmeta.test/api/mirrors/tmdb', language: 'en-US' }
    const results = await provider.schedules?.(managed, [
      { kind: 'tv', id: 201, range: december },
      ...Array.from({ length: 50 }, (_, index) => ({ kind: 'movie' as const, id: 101 + index, range: december })),
    ])
    expect(batch).toHaveBeenCalledTimes(1)
    expect(results?.[0]?.status).toBe('rejected')
    expect((results?.[0] as PromiseRejectedResult).reason).toBeInstanceOf(MetadataBusyError)
    expect(results).toHaveLength(51)
    expect(results?.[50]?.status).toBe('rejected')
    expect((results?.[50] as PromiseRejectedResult).reason).toBeInstanceOf(MetadataBusyError)
    expect(results?.[1]?.status).toBe('rejected')
    expect((results?.[1] as PromiseRejectedResult).reason).toBeInstanceOf(MetadataBusyError)
  })
  it('reads an undated season with episodes when its dated neighbours can overlap the range', async () => {
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (!url.searchParams.has('append_to_response')) {
        return Response.json({
          id: 37854,
          name: 'One Piece',
          seasons: [
            { season_number: 21, air_date: '2019-07-08', episode_count: 197 },
            { season_number: 22, air_date: null, episode_count: 67 },
            { season_number: 23, air_date: null, episode_count: 25 },
            { season_number: 24, air_date: null, episode_count: 0 },
          ],
        })
      }
      return Response.json({
        external_ids: { imdb_id: null, tvdb_id: null },
        'season/21': { episodes: [] },
        'season/22': { episodes: [{ episode_number: 1100, air_date: '2024-04-07', name: 'Episode 1100' }] },
        'season/23': { episodes: [] },
      })
    })
    vi.stubGlobal('fetch', fetch)
    const range = { from: '2024-04-07', to: '2024-04-07' }
    const result = await tmdbMediaProvider.schedule(source, 'tv', 37854, range)

    expect(result.episodes).toContainEqual({
      date: '2024-04-07',
      seasonNumber: 22,
      episodeNumber: 1100,
      episodeTitle: 'Episode 1100',
      seasonFinale: false,
    })
    const url = new URL(String((fetch.mock.calls[1] as unknown as [string | URL])[0]))
    expect(url.searchParams.get('append_to_response')).toBe('season/21,season/22,season/23,external_ids')
  })

  it('reads an undated season only between dated seasons that bracket the range', async () => {
    const seasons = [
      { season_number: 1, air_date: '1999-10-20', episode_count: 1 },
      { season_number: 2, air_date: null, episode_count: 16 },
      { season_number: 3, air_date: '2001-01-01', episode_count: 1 },
    ]
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (!url.searchParams.has('append_to_response')) return Response.json({ id: 301, name: 'Bracketed', seasons })
      return Response.json({
        external_ids: null,
        'season/1': { episodes: [] },
        'season/2': { episodes: [] },
        'season/3': { episodes: [] },
      })
    })
    vi.stubGlobal('fetch', fetch)
    const appends = () =>
      fetch.mock.calls
        .map(([input]) => new URL(String(input)))
        .filter((url) => url.searchParams.has('append_to_response'))
        .map((url) => url.searchParams.get('append_to_response'))

    await tmdbMediaProvider.schedule(source, 'tv', 301, { from: '2000-06-07', to: '2000-06-07' })
    expect(appends()).toEqual(['season/1,season/2,external_ids'])
    await tmdbMediaProvider.schedule(source, 'tv', 301, december)
    expect(appends()).toEqual(['season/1,season/2,external_ids', 'season/3,external_ids'])
    const before = fetch.mock.calls.length
    const empty = await tmdbMediaProvider.schedule(source, 'tv', 301, { from: '1998-01-01', to: '1998-01-02' })
    expect(empty.episodes).toEqual([])
    expect(fetch.mock.calls.length).toBe(before + 1)
  })

  it('leaves every undated season out when they would exceed the appended read limit', async () => {
    const seasons = [
      { season_number: 1, air_date: '2020-01-01', episode_count: 1 },
      ...Array.from({ length: 19 }, (_, index) => ({ season_number: index + 2, air_date: null, episode_count: 1 })),
    ]
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (!url.searchParams.has('append_to_response')) return Response.json({ id: 302, name: 'Many Undated', seasons })
      return Response.json({ external_ids: null, 'season/1': { episodes: [] } })
    })
    vi.stubGlobal('fetch', fetch)
    await tmdbMediaProvider.schedule(source, 'tv', 302, { from: '2024-04-07', to: '2024-04-07' })
    const url = new URL(String((fetch.mock.calls[1] as unknown as [string | URL])[0]))
    expect(url.searchParams.get('append_to_response')).toBe('season/1,external_ids')
  })

  it('batches an undated season whose dated neighbours overlap the range', async () => {
    const batch = vi
      .fn()
      .mockResolvedValueOnce([
        {
          status: 200,
          body: {
            id: 37854,
            name: 'One Piece',
            seasons: [
              { season_number: 21, air_date: '2019-07-08', episode_count: 197 },
              { season_number: 22, air_date: null, episode_count: 67 },
              { season_number: 23, air_date: null, episode_count: 25 },
              { season_number: 24, air_date: null, episode_count: 0 },
            ],
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          status: 200,
          body: {
            external_ids: { tvdb_id: 81797, imdb_id: null },
            'season/21': { episodes: [] },
            'season/22': { episodes: [{ episode_number: 1100, air_date: '2024-04-07', name: 'Episode 1100' }] },
            'season/23': { episodes: [] },
          },
        },
      ])
    const provider = createTmdbMediaProvider({
      baseUrl: (id) => `https://airmeta.test/api/mirrors/${id}`,
      providers: async () => ['tmdb'],
      batch,
    })
    const managed = { baseUrl: 'https://airmeta.test/api/mirrors/tmdb', language: 'en-US' }
    const results = await provider.schedules?.(managed, [
      { kind: 'tv', id: 37854, range: { from: '2024-04-07', to: '2024-04-07' } },
    ])

    expect(batch).toHaveBeenCalledTimes(2)
    const reads = batch.mock.calls[1]?.[0] as Array<{ path: string }>
    expect(decodeURIComponent(reads[0]?.path ?? '')).toContain(
      'append_to_response=season/21,season/22,season/23,external_ids',
    )
    expect(results?.[0]).toMatchObject({
      status: 'fulfilled',
      value: { episodes: [{ date: '2024-04-07', seasonNumber: 22, episodeNumber: 1100 }] },
    })
  })
})

describe('title card summaries', () => {
  const source = { baseUrl: 'https://airmeta.tftt.cc/api/mirrors/tmdb', language: 'zh-CN' }
  const title = { kind: 'movie', tmdbId: 42 } as const
  const film = {
    id: 42,
    title: 'Localized film',
    original_title: 'Original film',
    original_language: 'ja',
    release_date: '2026-01-01',
    poster_path: '/poster.jpg',
    backdrop_path: '/backdrop.jpg',
    genres: [{ id: 18, name: 'Drama' }],
    images: {
      posters: [{ file_path: '/plain.jpg', iso_639_1: null }],
      logos: [{ file_path: '/logo.png', iso_639_1: 'ja' }],
    },
  }

  it('reads one path per title and preserves partial batch successes', async () => {
    const batch = vi.fn(async () => [
      { status: 200, body: film },
      { status: 429, body: null, retryAfterSeconds: 45 },
      { status: 404, body: null },
      { status: 200, body: { id: 45 } },
    ])
    const provider = createTmdbMediaProvider({
      baseUrl: () => source.baseUrl,
      providers: async () => ['tmdb'],
      batch,
    })
    const results = await provider.summaries?.({ ...source, originalLanguage: true, localizedArtwork: false }, [
      title,
      { kind: 'tv', tmdbId: 43 },
      { kind: 'movie', tmdbId: 44 },
      { kind: 'movie', tmdbId: 45 },
    ])
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch).toHaveBeenCalledWith([
      {
        provider: 'tmdb',
        path: 'movie/42?language=zh-CN&append_to_response=images&include_image_language=zh%2Cen%2Cnull',
      },
      {
        provider: 'tmdb',
        path: 'tv/43?language=zh-CN&append_to_response=images&include_image_language=zh%2Cen%2Cnull',
      },
      {
        provider: 'tmdb',
        path: 'movie/44?language=zh-CN&append_to_response=images&include_image_language=zh%2Cen%2Cnull',
      },
      {
        provider: 'tmdb',
        path: 'movie/45?language=zh-CN&append_to_response=images&include_image_language=zh%2Cen%2Cnull',
      },
    ])
    expect(results).toMatchObject([
      {
        status: 'fulfilled',
        value: {
          id: 42,
          title: 'Original film',
          releaseYear: '2026',
          genres: ['Drama'],
          posterUrl: expect.stringContaining('/plain.jpg'),
          logoUrl: expect.stringContaining('/logo.png'),
        },
      },
      { status: 'rejected', reason: new MetadataBusyError(45) },
      { status: 'rejected', reason: new Error('TMDB request failed: 404') },
      { status: 'rejected', reason: new Error('TMDB summary has invalid title data.') },
    ])
  })

  it('uses the configured direct TMDB API when the administrator supplies credentials', async () => {
    const batch = vi.fn()
    const fetch = vi.fn(async () => Response.json(film))
    vi.stubGlobal('fetch', fetch)
    const provider = createTmdbMediaProvider({ baseUrl: () => source.baseUrl, providers: async () => ['tmdb'], batch })
    const results = await provider.summaries?.(
      { ...source, baseUrl: 'https://api.themoviedb.org/3', auth: { apiKey: 'fixture' } },
      [title],
    )
    expect(batch).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(
      new URL(
        'https://api.themoviedb.org/3/movie/42?language=zh-CN&append_to_response=images&include_image_language=zh%2Cen%2Cnull',
      ),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer fixture' }) }),
    )
    expect(results).toMatchObject([{ status: 'fulfilled', value: { title: 'Localized film', genres: ['Drama'] } }])
  })
})

it('treats a direct TMDB origin rate limit as an upstream error', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 429 })),
  )
  try {
    await expect(
      tmdbMediaProvider.summary({ baseUrl: 'https://custom-tmdb.test/3', language: 'en-US' }, 'movie', 603),
    ).rejects.toBeInstanceOf(ResourceUpstreamError)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('recognizes a rate limit from the configured AirMeta origin on each TMDB read', async () => {
  const origin = 'https://metadata.app.test'
  const source = { baseUrl: `${origin}/api/mirrors/tmdb`, language: 'en-US' }
  const range = { from: '2026-12-01', to: '2026-12-31' }
  const provider = createTmdbMediaProvider(undefined, origin)
  const error = new MetadataBusyError(45)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } })),
  )

  await Promise.all([
    expect(provider.season(source, 603, 1)).rejects.toEqual(error),
    expect(provider.searchPeople(source, 'Carrie-Anne Moss')).rejects.toEqual(error),
    expect(provider.schedule(source, 'movie', 603, range)).rejects.toEqual(error),
    expect(provider.imdbId(source, 'movie', 603)).rejects.toEqual(error),
    expect(provider.findByImdbId(source, 'tt0133093')).rejects.toEqual(error),
    expect(provider.list(source, '42')).rejects.toEqual(error),
    expect(provider.probe(source)).rejects.toEqual(error),
    expect(provider.schedules?.(source, [{ kind: 'movie', id: 603, range }])).resolves.toEqual([
      { status: 'rejected', reason: error },
    ]),
  ])
})

describe('TMDB romaji titles', () => {
  const source = { baseUrl: 'https://airmeta.tftt.cc/api/mirrors/tmdb', language: 'en-US' }
  const answers: Record<number, unknown> = {
    85937: {
      alternative_titles: {
        results: [
          { iso_3166_1: 'JP', type: 'Romaji', title: 'Kimetsu no Yaiba' },
          { iso_3166_1: 'JP', type: 'Season 3 Romaji', title: 'Kimetsu no Yaiba: Yuukaku-hen' },
          { iso_3166_1: 'JP', type: 'Season 4', title: 'Kimetsu no Yaiba Katanakaji no Sato Hen' },
          {
            iso_3166_1: 'US',
            type: 'Season 5',
            title: 'Demon Slayer: Kimetsu no Yaiba Hashira Training Arc',
          },
        ],
      },
    },
    1429: {
      alternative_titles: {
        results: [
          { iso_3166_1: 'JP', type: 'romaji', title: 'Shingeki no Kyojin' },
          { iso_3166_1: 'JP', type: 'initialism', title: 'SNK' },
          { iso_3166_1: 'JP', type: 'romaji', title: 'Shingeki no Kyojin The Final Season' },
          { iso_3166_1: 'JP', type: 'OAD title romaji', title: 'Shingeki no Kyojin Lost Girls' },
          { iso_3166_1: 'JP', type: ' ROMANIZED ', title: 'Shingeki no Kyojin: Romanized' },
          { iso_3166_1: 'JP', type: 'Romanization', title: 'Shingeki no Kyojin: Romanization' },
          { iso_3166_1: 'JP', type: '', title: 'Empty type' },
        ],
      },
    },
  }

  function stub() {
    const fetch = vi.fn(async (input: string | URL) => {
      const id = Number(new URL(input.toString()).pathname.split('/').pop())
      return Response.json(answers[id])
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
  }

  it('reads the alternative titles of the series, keeping only romaji labels', async () => {
    const fetch = stub()
    const provider = createTmdbMediaProvider()

    await expect(provider.romajiTitles?.(source, 85937)).resolves.toEqual(['Kimetsu no Yaiba'])
    await expect(provider.romajiTitles?.(source, 1429)).resolves.toEqual([
      'Shingeki no Kyojin',
      'Shingeki no Kyojin The Final Season',
      'Shingeki no Kyojin: Romanized',
      'Shingeki no Kyojin: Romanization',
    ])
    expect(fetch.mock.calls.map(([input]) => input.toString())).toEqual([
      'https://airmeta.tftt.cc/api/mirrors/tmdb/tv/85937?append_to_response=alternative_titles',
      'https://airmeta.tftt.cc/api/mirrors/tmdb/tv/1429?append_to_response=alternative_titles',
    ])
  })

  it('skips malformed alternative title answers and reports missing, busy and failed series', async () => {
    const malformed: Record<number, unknown> = {
      1: {},
      2: { alternative_titles: null },
      3: { alternative_titles: {} },
      4: { alternative_titles: { results: 'not an array' } },
      5: {
        alternative_titles: {
          results: [
            null,
            'bad',
            {},
            { type: 'romaji' },
            { type: 'romaji', title: '' },
            { type: 'romaji', title: '   ' },
            { type: 'romaji', title: 42 },
            { type: null, title: 'No type' },
            { title: 'Missing type' },
            { type: 'romaji', title: '  Kept  ' },
          ],
        },
      },
    }
    const fetch = vi.fn(async (input: string | URL) => {
      const id = Number(new URL(input.toString()).pathname.split('/').pop())
      if (id === 404) return new Response(null, { status: 404 })
      if (id === 429) return new Response(null, { status: 429, headers: { 'Retry-After': '45' } })
      if (id === 500) return new Response(null, { status: 500 })
      return Response.json(malformed[id])
    })
    vi.stubGlobal('fetch', fetch)
    const provider = createTmdbMediaProvider()

    for (const id of [1, 2, 3, 4]) {
      await expect(provider.romajiTitles?.(source, id)).resolves.toEqual([])
    }
    await expect(provider.romajiTitles?.(source, 5)).resolves.toEqual(['Kept'])
    await expect(provider.romajiTitles?.(source, 404)).resolves.toEqual([])
    await expect(provider.romajiTitles?.(source, 429)).rejects.toBeInstanceOf(MetadataBusyError)
    await expect(provider.romajiTitles?.(source, 500)).rejects.toBeInstanceOf(ResourceUpstreamError)
  })
})
