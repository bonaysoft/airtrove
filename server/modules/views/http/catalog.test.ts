import type { Env } from '@server/env'
import { normalizeProblemMiddleware, requestBoundaryMiddleware } from '@server/kernel/protocol'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createAirMetaBooks } from '@server/modules/metadata/gateways/airmeta-books'
import { createAirMetaMusicCharts } from '@server/modules/metadata/gateways/airmeta-music-charts'
import { createAirMetaMusicDetail } from '@server/modules/metadata/gateways/airmeta-music-detail'
import { createMemorySiteSettings } from '@server/modules/platform'
import type { Deps } from '@server/modules/views/usecases/deps'
import { bookWork } from '@server/test-support/composed-books'
import type { BookDetails, MediaDetails, MusicAlbumDetails, MusicAlbumSearchItem } from '@shared/types/metadata'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerBookRoutes } from './books'
import { registerResourceApiRoutes } from './catalog-items'
import { registerChartRoutes } from './charts'
import type { ViewsEnv } from './env'
import { registerMediaRoutes } from './media'
import { registerMusicRoutes } from './music'
import { bookPageRoutes } from './routes'

const albumId = 'mb-12345678-1234-4234-8234-123456789abc'
const albumKey = `airmeta:album:${albumId}`
const editionKey = 'musicbrainz:release:22345678-1234-4234-8234-123456789abc'
const songId = 'mb-32345678-1234-4234-8234-123456789abc'
const songKey = `airmeta:song:${songId}`
const bookKey = 'airmeta:book:ol-OL1W'
const bookEditionKey = 'openlibrary:edition:OL2M'
const movie = {
  id: 550,
  kind: 'movie' as const,
  title: 'Fixture',
  originalTitle: 'Fixture',
  overview: '',
  posterUrl: null,
  backdropUrl: null,
  releaseYear: '1999',
  rating: 8,
  genres: ['Drama'],
}
const season = {
  id: 101,
  seasonNumber: 0,
  title: 'Specials',
  overview: '',
  posterUrl: null,
  airDate: null,
  episodeCount: 1,
  rating: null,
  seriesId: 55,
  episodes: [
    {
      id: 1001,
      episodeNumber: 1,
      title: 'Special episode',
      overview: '',
      stillUrl: null,
      airDate: null,
      runtime: null,
      rating: null,
    },
  ],
}
const book: BookDetails = {
  mediaKey: bookKey,
  title: 'Book',
  authors: [],
  languages: [],
  firstPublishYear: null,
  coverUrl: null,
  isbnCandidates: [],
  editionKeys: [bookEditionKey],
  aliases: [],
  description: null,
  subjects: [],
  covers: [],
  workKey: bookKey,
  editionKey: bookEditionKey,
  editions: [],
}
const album: MusicAlbumSearchItem = {
  mediaKey: albumKey,
  albumId,
  title: 'Album',
  artist: null,
  artists: [],
  firstReleaseDate: '2020',
  releaseYear: '2020',
  releaseDate: '2020',
  country: null,
  primaryType: 'Album',
  secondaryTypes: [],
  disambiguation: null,
  coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
}
const edition = {
  mediaKey: editionKey,
  mbid: editionKey.split(':')[2],
  title: 'Album, edition two',
  date: '2021',
  country: 'JP',
  status: 'Official',
  barcode: null,
  formats: ['CD'],
}
const track = {
  position: 1,
  number: '1',
  title: 'Recording',
  lengthMs: 123,
  externalIds: [{ source: 'musicbrainz', type: 'recording', id: '32345678-1234-4234-8234-123456789abc' }],
  songKey,
  isrcs: [],
}
const albumDetails: MusicAlbumDetails = {
  ...album,
  detailMediaKey: albumKey,
  idAliases: [],
  externalIds: [{ source: 'musicbrainz', type: 'release-group', id: '12345678-1234-4234-8234-123456789abc' }],
  releaseMbid: edition.mbid,
  preferredRelease: edition,
  releases: [edition],
  country: 'JP',
  releaseDate: '2021',
  barcode: null,
  aliases: [],
  formats: ['CD'],
  media: [
    { position: 1, format: 'CD', title: null, trackCount: 1, tracks: [track] },
    { position: 2, format: 'CD', title: null, trackCount: 1, tracks: [{ ...track, title: 'Another track position' }] },
  ],
}

function fixture(overrides: Partial<Deps> = {}) {
  const deps = {
    mediaSourcesRepo: {
      findEnabled: vi.fn(async () => ({ credentials: { apiKey: 'fixture' }, options: { language: 'en-US' } })),
    },
    mediaProvider: {
      searchPage: vi.fn(async () => ({ results: [movie], page: 1, totalResults: 1, totalPages: 1 })),
      discover: vi.fn(async () => ({ results: [movie], page: 1, totalResults: 1, totalPages: 1 })),
      details: vi.fn(async () => ({ ...movie, seasons: [season] }) as unknown as MediaDetails),
      titleExtras: vi.fn(async () => ({
        facts: {
          kind: 'movie' as const,
          id: 550,
          title: 'Fixture',
          originalTitle: 'Fixture',
          language: 'EN',
          originalLanguageCode: 'en',
          genres: ['Drama'],
          ids: { tmdb: '550', imdb: null, tvdb: null },
          collectionId: null,
          directorId: null,
          logoUrl: null,
          hasPreferredLogo: false,
        },
        collection: null,
        directorFilms: [movie],
        logoUrl: null,
      })),
      seasons: vi.fn(async () => [season]),
      season: vi.fn(async () => season),
      chartPage: vi.fn(async () => ({ results: [movie], ranks: [22], page: 2, totalResults: 50, totalPages: 3 })),
      personCredits: vi.fn(async () => ({
        person: { id: 7, name: 'Person' },
        credits: [
          { kind: 'cast', role: 'Hero', media: movie },
          { kind: 'crew', role: 'Director', media: movie },
        ],
      })),
      searchPeople: vi.fn(async () => [
        { id: 7, name: 'Person', knownForDepartment: 'Directing', portraitUrl: null, knownFor: ['Film'] },
      ]),
    },
    composedBooks: {
      read: vi.fn(async (kind: string, path: string, params: URLSearchParams) => {
        const page = Number(params.get('page') ?? 1)
        const pageSize = Number(params.get('pageSize') ?? 20)
        if (kind === 'work')
          return bookWork({
            requestedId: decodeURIComponent(path.split('/').at(-1) ?? ''),
            editions: Array.from({ length: 21 }, () => ({
              key: 'OL2M',
              title: book.title,
              year: null,
              isbn13: '9780140328721',
              language: null,
            })),
          })
        if (path.startsWith('charts/douban-'))
          return {
            items: Array.from({ length: pageSize }, (_, index) => {
              const offset = (page - 1) * pageSize + index
              return {
                airmetaId: `am-${1000 + offset}`,
                work: null,
                doubanId: String(1000 + offset),
                title: `书 ${offset + 1}`,
                isbns13: [],
              }
            }),
            pagination: { page, pageSize, total: 250, totalPages: Math.ceil(250 / pageSize) },
          }
        return { items: [bookWork()], pagination: { page, pageSize, total: 1, totalPages: 1 } }
      }),
    },
    bookProvider: {
      search: vi.fn(async () => ({ results: [book], page: 1, totalResults: 1, totalPages: 1 })),
      discover: vi.fn(async () => ({ results: [book], page: 1, totalResults: 1, totalPages: 1 })),
      details: vi.fn(async (key: string) => ({ ...book, mediaKey: key })),
      editions: vi.fn(async () => ({
        results: [{ mediaKey: bookEditionKey }],
        page: 2,
        totalResults: 21,
        totalPages: 2,
      })),
    },
    composedMusicSearch: {
      albums: vi.fn(
        async (_input: {
          q?: string
          artist?: string
          title?: string
          genre?: string
          releaseType?: string
          year?: string
          page?: number
          pageSize?: number
        }) => ({ results: [album], page: 1, totalResults: 99, totalPages: 5, degraded: false }),
      ),
      artists: vi.fn(async () => ({ items: [] })),
      songs: vi.fn(async () => ({ items: [] })),
    },
    musicProvider: {
      editions: vi.fn(async () => ({ results: [edition], page: 1, totalResults: 1, totalPages: 1 })),
    },
    musicDetail: {
      album: vi.fn(async () => ({ ...albumDetails, genres: ['jazz'] })),
      recording: vi.fn(async () => ({
        mediaKey: songKey,
        idAliases: [],
        externalIds: [{ source: 'musicbrainz', type: 'recording', id: '32345678-1234-4234-8234-123456789abc' }],
        title: 'Recording',
        artists: [],
        durationMs: 123,
        isrcs: [],
        albumEditions: [{ mediaKey: editionKey, title: edition.title }],
        album: {
          mediaKey: albumKey,
          albumId,
          title: 'Album',
          primaryType: 'Album',
          releaseYear: '2020',
          coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
        },
      })),
      discover: vi.fn(async () => ({
        results: [{ ...album, mediaKey: editionKey, resourceType: 'release' }],
        page: 1,
        totalResults: 999,
        totalPages: 50,
      })),
    },
    musicCharts: {
      chart: vi.fn(async ({ kind }: { kind: string }) => ({
        results: kind === 'albums' ? [deezerAlbum] : [],
        page: 1,
        totalResults: 93,
        totalPages: 4,
      })),
      newReleases: vi.fn(async () => ({ results: [deezerAlbum], page: 1, totalResults: 1, totalPages: 1 })),
    },
    musicCountryCharts: {
      chart: vi.fn(async () => ({
        results: [{ ...deezerAlbum, mediaKey: 'applemusic:album:1440857781', provider: 'applemusic' }],
        page: 1,
        totalResults: 100,
        totalPages: 5,
      })),
    },
    spotifyCharts: {
      chart: vi.fn(async () => ({
        results: [{ ...deezerAlbum, mediaKey: 'kworb:track:t1', provider: 'kworb' }],
        page: 1,
        totalResults: 100,
        totalPages: 5,
      })),
    },
    listenBrainzCharts: {
      chart: vi.fn(async () => ({
        results: [
          { ...deezerAlbum, mediaKey: 'listenbrainz:album:abc', provider: 'listenbrainz', pageKey: editionKey },
        ],
        page: 1,
        totalResults: 100,
        totalPages: 5,
      })),
    },
    musicIds: {
      match: vi.fn(async (queries: Array<{ source: string; type: string; id: string }>) =>
        queries.map(({ source, id }) => {
          if (id === '404') return null
          if (source === 'applemusic') return undefined
          return id === '3135556'
            ? {
                airmeta: { song: songId, album: null, artist: null },
                title: 'Harder',
                artist: 'Daft Punk',
              }
            : { airmeta: null, title: 'Unknown song', artist: 'Someone' }
        }),
      ),
    },
    metadataCloud: {
      baseUrl: (provider: string) => `https://airmeta.test/api/mirrors/${provider}`,
      providers: async () => ['musicbrainz'],
      batch: async () => [],
    },
    metadataSettingsRepo: { listAddons: async () => [] },
    bookLibraryRepo: { listFiles: vi.fn(async (): Promise<{ book: { bookKey: string } }[]> => []) },
    musicLibraryRepo: { heldAlbumKeys: async () => [] },
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
  }
  Object.assign(deps, overrides)
  const app = new Hono<ViewsEnv>()
  app.use('*', requestBoundaryMiddleware)
  app.use('*', normalizeProblemMiddleware)
  app.use('*', async (c, next) => {
    c.set('deps', deps as unknown as Deps)
    c.set('principal', { userId: 'user-1', role: 'user' })
    await next()
  })
  const catalog = new Hono<ViewsEnv>()
  registerResourceApiRoutes(catalog)
  registerMediaRoutes(catalog)
  registerBookRoutes(catalog)
  registerMusicRoutes(catalog)
  app.route('/api/catalog', catalog)
  app.route('/api', bookPageRoutes)
  registerChartRoutes(app)
  const request = (path: string) =>
    app.fetch(new Request(`https://app.test${path}`), { PUBLIC_APP_ORIGIN: 'https://app.test' } as Env)
  return { deps, request }
}

const deezerAlbum = {
  mediaKey: 'deezer:album:302127',
  provider: 'deezer',
  resourceType: 'album',
  pageKey: 'deezer:album:302127',
  title: 'Discovery',
  artist: 'Daft Punk',
  albumTitle: null,
  releaseType: 'album',
  releaseDate: null,
  explicit: false,
  imageUrl: 'https://cdn/disc-1000.jpg',
  thumbnailUrl: 'https://cdn/disc-500.jpg',
}

describe('catalog resources and parent relationships', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('queries movie collections without exposing upstream sort names or ignoring filters', async () => {
    const { request, deps } = fixture()
    const response = await request('/api/catalog/movies?year=2020&orderBy=rating%20desc')
    expect(response.status).toBe(200)
    expect(deps.mediaProvider.discover.mock.calls[0]).toEqual([
      expect.any(Object),
      expect.objectContaining({ kind: 'movie', year: 2020, sortBy: 'vote_average.desc' }),
    ])
    expect(await response.json()).toMatchObject({
      items: [{ mediaKey: 'tmdb:movie:550', links: { self: 'https://app.test/api/catalog/movies/550' } }],
      pagination: { totalItems: 1 },
    })
    expect((await request('/api/catalog/movies?q=Film&year=2020')).status).toBe(422)
    expect((await request('/api/catalog/movies?sortBy=vote_average.desc')).status).toBe(422)
    expect((await request('/api/catalog/movies?pageSize=25')).status).toBe(422)
  })

  it('keeps mixed search results as projections pointing to canonical resources', async () => {
    const { request, deps } = fixture()
    const response = await request('/api/catalog/items?q=Film&page=3')
    expect(response.status).toBe(200)
    expect(deps.mediaProvider.searchPage.mock.calls[0]).toEqual([
      expect.any(Object),
      { query: 'Film', page: 3, kind: undefined },
    ])
    expect(await response.json()).toMatchObject({
      items: [{ links: { self: 'https://app.test/api/catalog/movies/550' } }],
      pagination: { page: 1, pageSize: 20 },
    })
  })

  it('resolves season zero and addresses episodes within their series and season', async () => {
    const { request } = fixture()
    const seasons = await request('/api/catalog/series/55/seasons')
    expect(await seasons.json()).toMatchObject({
      items: [{ seasonNumber: 0, links: { self: 'https://app.test/api/catalog/series/55/seasons/0' } }],
    })
    const episode = await request('/api/catalog/series/55/seasons/0/episodes/1')
    expect(await episode.json()).toMatchObject({
      title: 'Special episode',
      links: { season: 'https://app.test/api/catalog/series/55/seasons/0' },
    })
    expect((await request('/api/catalog/series/55/seasons/0/episodes/2')).status).toBe(404)
  })

  it('separates person profiles from cast relationships, and embeds credits on include=credits', async () => {
    const { request, deps } = fixture()
    const profile = await (await request('/api/catalog/people/7')).json()
    expect(profile).toMatchObject({
      id: 7,
      name: 'Person',
      links: { credits: 'https://app.test/api/catalog/people/7/credits' },
    })
    expect(profile).not.toHaveProperty('credits')

    deps.mediaProvider.personCredits.mockClear()
    const embedded = await (await request('/api/catalog/people/7?include=credits')).json()
    expect(embedded).toMatchObject({
      id: 7,
      name: 'Person',
      credits: [
        { kind: 'cast', role: 'Hero', media: { id: 550 } },
        { kind: 'crew', role: 'Director', media: { id: 550 } },
      ],
    })
    expect(deps.mediaProvider.personCredits).toHaveBeenCalledTimes(1)

    const credits = await (await request('/api/catalog/people/7/credits')).json()
    expect(credits).toMatchObject({
      items: [
        { kind: 'cast', role: 'Hero', media: { id: 550 } },
        { kind: 'crew', role: 'Director', media: { id: 550 } },
      ],
    })
    expect(credits).not.toHaveProperty('person')
  })

  it('serves movie and series extras from dedicated endpoints', async () => {
    const { request } = fixture()
    expect(await (await request('/api/catalog/movies/550/extras')).json()).toEqual({
      collection: null,
      directorFilms: [movie],
      externalRatings: [],
    })
    expect(await (await request('/api/catalog/series/55/extras')).json()).toEqual({
      collection: null,
      directorFilms: [movie],
      externalRatings: [],
    })
  })

  it('rejects an invalid extras context before reading the provider', async () => {
    const { request, deps } = fixture()
    const valid = {
      title: 'Fixture',
      originalTitle: 'Fixture',
      language: 'EN',
      originalLanguageCode: 'en',
      genres: ['Drama'],
      imdb: 'tt0137523',
      tvdb: '42',
      collectionId: 1,
      directorId: 2,
      logoUrl: null,
      hasPreferredLogo: false,
    }
    const invalid = [
      '{',
      JSON.stringify({ ...valid, unknown: true }),
      JSON.stringify({ ...valid, imdb: '../x' }),
      JSON.stringify({ ...valid, tvdb: '1/2' }),
      JSON.stringify({ ...valid, collectionId: -1 }),
      'x'.repeat(4001),
    ]
    for (const path of ['/api/catalog/movies/550/extras', '/api/catalog/series/55/extras']) {
      for (const context of invalid) {
        const response = await request(`${path}?context=${encodeURIComponent(context)}`)
        expect(response.status).toBe(422)
      }
    }
    expect(deps.mediaProvider.titleExtras).not.toHaveBeenCalled()
  })

  it('omits extrasContext when the provider gave no facts, and never exposes raw facts', async () => {
    const { request, deps } = fixture()
    const plain = (await (await request('/api/catalog/movies/550')).json()) as Record<string, unknown>
    expect(plain).not.toHaveProperty('extrasContext')

    const coreFacts = {
      kind: 'movie' as const,
      id: 550,
      title: 'Fixture',
      originalTitle: 'Fixture',
      language: 'EN',
      originalLanguageCode: 'en',
      genres: ['Drama'],
      ids: { tmdb: '550', imdb: 'tt0137523', tvdb: '42' },
      collectionId: 726871,
      directorId: 137427,
      logoUrl: null,
      hasPreferredLogo: false,
    }
    deps.mediaProvider.details.mockResolvedValueOnce({ ...movie, seasons: [season], coreFacts } as never)
    const withFacts = (await (await request('/api/catalog/movies/550')).json()) as Record<string, unknown>
    expect(withFacts).not.toHaveProperty('coreFacts')
    expect(withFacts).not.toHaveProperty('hasPreferredLogo')
    expect(typeof withFacts.extrasContext).toBe('string')
    expect(JSON.parse(String(withFacts.extrasContext))).toMatchObject({
      imdb: 'tt0137523',
      tvdb: '42',
      collectionId: 726871,
      directorId: 137427,
    })
  })

  it('finds people by name, each linking to their profile', async () => {
    const { request } = fixture()
    expect(await (await request('/api/catalog/people?q=Person')).json()).toEqual({
      items: [
        {
          id: 7,
          name: 'Person',
          knownForDepartment: 'Directing',
          portraitUrl: null,
          knownFor: ['Film'],
          links: { self: 'https://app.test/api/catalog/people/7' },
        },
      ],
      pagination: { page: 1, pageSize: 1, totalItems: 1, totalPages: 1 },
    })
    expect((await request('/api/catalog/people')).status).toBe(422)
  })

  it("lists an author's works, taking exactly one of q, subject or author", async () => {
    const { request, deps } = fixture()
    const response = await request('/api/catalog/books?author=Liu%20Cixin&pageSize=12')
    expect(response.status).toBe(200)
    expect(deps.composedBooks.read).toHaveBeenCalledWith(
      'page',
      'works',
      new URLSearchParams({ page: '1', pageSize: '12', authorName: 'Liu Cixin' }),
      undefined,
    )
    expect((await request('/api/catalog/books?author=Liu&q=dune')).status).toBe(422)
  })

  it('lists associated book editions while retaining one canonical edition address [spec: books/pages/airmeta-editions]', async () => {
    const { request } = fixture()
    const response = await request(`/api/catalog/books/${bookKey}/editions?page=2`)
    expect(await response.json()).toMatchObject({
      items: [
        {
          links: {
            self: `https://app.test/api/catalog/book-editions/${encodeURIComponent(bookEditionKey)}`,
            book: `https://app.test/api/catalog/books/${encodeURIComponent(bookKey)}`,
          },
        },
      ],
      pagination: { totalItems: 21 },
    })
    expect((await request(`/api/catalog/books/${bookEditionKey}`)).status).toBe(422)
    const resolved = await (await request('/api/catalog/book-editions?isbn=9780140328721')).json()
    expect(resolved).toMatchObject({
      items: [
        {
          mediaKey: bookKey,
          editionKey: bookEditionKey,
          links: { self: `https://app.test/api/catalog/books/${encodeURIComponent(bookKey)}` },
        },
      ],
    })
  })

  it('opens a book from an old address at its AirMeta book, naming its aliases and source', async () => {
    const { request, deps } = fixture()
    deps.composedBooks.read.mockImplementation(async (_kind: string, path: string) =>
      bookWork({ requestedId: decodeURIComponent(path.split('/').at(-1) ?? ''), identity: { aliases: ['OL1W'] } }),
    )
    for (const key of ['openlibrary:work:OL1W', 'isbn:book:9780140328721', 'doubanbook:book:1007305', bookKey]) {
      const response = await request(`/api/catalog/books/${key}`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        mediaKey: bookKey,
        idAliases: ['OL1W'],
        source: { provider: 'openlibrary', url: 'https://openlibrary.org/works/OL1W' },
        links: { self: `https://app.test/api/catalog/books/${encodeURIComponent(bookKey)}` },
      })
    }
    expect(deps.composedBooks.read.mock.calls.map(([, path]) => path)).toEqual([
      'works/OL1W',
      'works/isbn%3A9780140328721',
      'works/douban%3A1007305',
      'works/ol-OL1W',
    ])
    for (const key of ['airmeta:album:ol-OL1W', 'openlibrary:work:dune', 'airmeta:book:OL1W']) {
      expect((await request(`/api/catalog/books/${key}`)).status).toBe(422)
    }
    expect((await request('/api/catalog/books/openlibrary:work:OL1W/editions')).status).toBe(422)
  })

  it('addresses albums, songs and artists by AirMeta keys and editions by their MusicBrainz release', async () => {
    const { request, deps } = fixture()
    expect((await request(`/api/catalog/albums/${albumKey}`)).status).toBe(200)
    expect((await request(`/api/catalog/album-editions/${editionKey}`)).status).toBe(200)
    expect(deps.musicDetail.album.mock.calls).toEqual([[albumId], [editionKey.split(':')[2], true]])
    expect((await request(`/api/catalog/recordings/${songKey}`)).status).toBe(200)
    expect(deps.musicDetail.recording).toHaveBeenCalledExactlyOnceWith(songId)
    for (const path of [
      '/api/catalog/albums/musicbrainz:release-group:12345678-1234-4234-8234-123456789abc',
      `/api/catalog/albums/${songKey}`,
      `/api/catalog/album-editions/${albumKey}`,
      '/api/catalog/recordings/musicbrainz:recording:32345678-1234-4234-8234-123456789abc',
      '/api/catalog/artists/musicbrainz:artist:12345678-1234-4234-8234-123456789abc',
    ]) {
      expect((await request(path)).status).toBe(422)
    }
  })

  it('puts physical discs on an edition, keeping an album independent of its selected edition', async () => {
    const { request } = fixture()
    const resource = await (await request(`/api/catalog/albums/${albumKey}`)).json()
    expect(resource).toMatchObject({
      mediaKey: albumKey,
      preferredEdition: { mediaKey: editionKey, discs: [{ position: 1 }, { position: 2 }] },
    })
    expect(resource).not.toHaveProperty('media')
    expect(resource).not.toHaveProperty('detailMediaKey')
    const first = await (await request(`/api/catalog/album-editions/${editionKey}/discs/1/tracks/1`)).json()
    const second = await (await request(`/api/catalog/album-editions/${editionKey}/discs/2/tracks/1`)).json()
    expect(first).toMatchObject({
      title: 'Recording',
      links: { self: expect.stringContaining('/discs/1/tracks/1'), recording: expect.stringContaining('/recordings/') },
    })
    expect(second).toMatchObject({
      title: 'Another track position',
      links: { self: expect.stringContaining('/discs/2/tracks/1') },
    })
    expect((await request(`/api/catalog/album-editions/${editionKey}/discs/3/tracks`)).status).toBe(404)
    expect((await request(`/api/catalog/albums/${editionKey}`)).status).toBe(422)
  })

  it('links an album to its preferred edition on request, reading only the album', async () => {
    const { request, deps } = fixture()
    const resource = await (await request(`/api/catalog/albums/${albumKey}?edition=link`)).json()
    expect(resource).toMatchObject({
      mediaKey: albumKey,
      resourceType: 'album',
      genres: ['jazz'],
      aliases: [],
      preferredEdition: null,
      links: {
        self: `https://app.test/api/catalog/albums/${encodeURIComponent(albumKey)}`,
        preferredEdition: `https://app.test/api/catalog/album-editions/${encodeURIComponent(editionKey)}`,
      },
    })
    expect(deps.musicDetail.album).toHaveBeenCalledExactlyOnceWith(albumId)
    expect((await request(`/api/catalog/albums/${albumKey}?edition=other`)).status).toBe(422)
  })

  it('addresses recordings independently of the disc positions that reference them', async () => {
    const { request } = fixture()
    const resource = await (await request(`/api/catalog/recordings/${songKey}`)).json()
    expect(resource).toMatchObject({
      mediaKey: songKey,
      albumEditions: [
        { links: { self: `https://app.test/api/catalog/album-editions/${encodeURIComponent(editionKey)}` } },
      ],
    })
  })

  it('names the album a recording is filed under, at its own address', async () => {
    const { request } = fixture()
    const resource = (await (await request(`/api/catalog/recordings/${songKey}`)).json()) as { album: unknown }
    expect(resource.album).toMatchObject({
      mediaKey: albumKey,
      title: 'Album',
      links: { self: `https://app.test/api/catalog/albums/${encodeURIComponent(albumKey)}` },
    })
  })

  it('answers a music service item with the AirMeta ids it was matched to', async () => {
    const { request, deps } = fixture()
    const matched = await request('/api/catalog/music-source-items/deezer/track/3135556')
    expect(matched.status).toBe(200)
    expect(await matched.json()).toMatchObject({
      source: 'deezer',
      type: 'track',
      id: '3135556',
      airmeta: { song: songId },
      sourceUrl: 'https://www.deezer.com/track/3135556',
      links: { self: 'https://app.test/api/catalog/music-source-items/deezer/track/3135556' },
    })
    expect(deps.musicIds.match).toHaveBeenCalledWith([{ source: 'deezer', type: 'track', id: '3135556' }])

    const unmatched = await (
      await request('/api/catalog/music-source-items/spotify/album/4LH4d3cOWNNsVw41Gqt2kv')
    ).json()
    expect(unmatched).toMatchObject({
      airmeta: null,
      title: 'Unknown song',
      artist: 'Someone',
      sourceUrl: 'https://open.spotify.com/album/4LH4d3cOWNNsVw41Gqt2kv',
    })
    expect((await request('/api/catalog/music-source-items/deezer/artist/404')).status).toBe(404)
    const unreachable = await request('/api/catalog/music-source-items/applemusic/track/1440857781')
    expect(unreachable.status).toBe(502)
    expect(((await unreachable.json()) as { type: string }).type).toMatch(/upstream-unavailable$/)
    expect((await request('/api/catalog/music-source-items/tidal/track/1')).status).toBe(422)
    expect((await request('/api/catalog/music-source-items/spotify/track/123')).status).toBe(422)
    expect(deps.musicIds.match).toHaveBeenCalledTimes(4)
  })

  it('exposes filters on album collections and omits invented totals', async () => {
    const { request, deps } = fixture()
    const response = await request('/api/catalog/albums?genre=jazz&year=2024&releaseType=ep&pageSize=25')
    expect(deps.composedMusicSearch.albums.mock.calls[0][0]).toEqual(
      expect.objectContaining({ genre: 'jazz', year: '2024', releaseType: 'ep', page: 1, pageSize: 25 }),
    )
    expect(await response.json()).toMatchObject({ pagination: { page: 1, pageSize: 25 } })
    expect((await request('/api/catalog/albums?mode=popular')).status).toBe(422)
  })

  it('publishes composed charts when AirMeta is reachable and hides them during an outage', async () => {
    const { request, deps } = fixture()
    const providers = vi.spyOn(deps.metadataCloud, 'providers').mockResolvedValue(['musicbrainz'])
    const response = await request('/charts')
    const { items } = (await response.json()) as { items: { source: string }[] }
    expect(items.map(({ source }) => source)).toContain('deezer')
    expect(items.map(({ source }) => source)).toContain('listenbrainz')
    expect(items.map(({ source }) => source)).toContain('openlibrary')
    expect((await request('/charts/album-editions-popular')).status).toBe(200)
    expect((await request('/charts/album-editions-popular/entries')).status).toBe(200)
    expect(deps.listenBrainzCharts.chart).toHaveBeenCalledOnce()
    providers.mockResolvedValue([])
    const unavailable = (await (await request('/charts')).json()) as { items: typeof items }
    expect(new Set(unavailable.items.map(({ source }) => source))).toEqual(new Set(['tmdb']))
    expect((await request('/charts/album-editions-popular')).status).toBe(404)
  })

  it('rejects a 257-character album query before calling the provider', async () => {
    const { request, deps } = fixture()
    expect((await request(`/api/catalog/albums?q=${'a'.repeat(257)}`)).status).toBe(400)
    expect(deps.composedMusicSearch.albums).not.toHaveBeenCalled()
  })

  it('publishes chart definitions and validates their periods and entry types', async () => {
    const { request } = fixture()
    const definitions = await request('/charts')
    expect(await definitions.json()).toMatchObject({
      items: expect.arrayContaining([
        {
          id: 'album-editions-popular',
          title: expect.any(String),
          itemTypes: ['album-edition'],
          periods: ['week', 'month', 'year', 'all'],
          defaultPeriod: 'all',
          source: 'listenbrainz',
          links: expect.any(Object),
        },
      ]),
    })
    expect((await request('/charts/screen-trending/entries?period=year')).status).toBe(422)
    expect((await request('/charts/movies-popular/entries?genre=jazz')).status).toBe(422)
    expect((await request('/charts/missing/entries')).status).toBe(404)
    const entries = await (await request('/charts/album-editions-popular/entries?period=week')).json()
    expect(entries).toMatchObject({
      items: [
        {
          rank: 1,
          item: { resourceType: 'album', pageKey: editionKey },
        },
      ],
      pagination: { page: 1, pageSize: 20 },
    })
    expect(entries).toHaveProperty('pagination.totalItems', 100)
  })

  it("serves Douban's Top 250 and new books, each book at its AirMeta book [spec: books/discovery/douban-charts]", async () => {
    const { request, deps } = fixture()
    deps.metadataCloud.providers = async () => ['doubanbook']
    expect(await (await request('/charts/books-douban-top250')).json()).toMatchObject({ source: 'doubanbook' })
    const response = await request('/charts/books-douban-top250/entries?page=2&pageSize=24')
    expect(response.status).toBe(200)
    expect(deps.composedBooks.read).toHaveBeenCalledExactlyOnceWith(
      'page',
      'charts/douban-top250',
      new URLSearchParams({ page: '2', pageSize: '24' }),
      undefined,
    )
    const entries = (await response.json()) as { items: unknown[]; pagination: unknown }
    expect(entries.items).toHaveLength(24)
    expect(entries.items[0]).toMatchObject({
      rank: 25,
      item: {
        mediaKey: 'airmeta:book:am-1024',
        title: '书 25',
        links: { self: `https://app.test/api/catalog/books/${encodeURIComponent('airmeta:book:am-1024')}` },
      },
    })
    expect(entries.pagination).toEqual({ page: 2, pageSize: 24, totalItems: 250, totalPages: 11 })
    expect((await request('/charts/books-douban-new/entries')).status).toBe(200)
    expect(deps.composedBooks.read).toHaveBeenLastCalledWith('page', 'charts/douban-new', expect.anything(), undefined)
  })

  it('marks only the held Douban id when two books share a title and author [spec: books/discovery/douban-chart-holdings]', async () => {
    const { request, deps } = fixture()
    deps.metadataCloud.providers = async () => ['doubanbook']
    const sameName = { work: null, title: '同名书', authors: [{ name: '作者' }], isbns13: [] }
    deps.composedBooks.read.mockResolvedValueOnce({
      items: [
        { ...sameName, airmetaId: 'am-1001', doubanId: '1001' },
        { ...sameName, airmetaId: 'am-1002', doubanId: '1002' },
      ],
      pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
    })
    deps.bookLibraryRepo.listFiles.mockResolvedValueOnce([{ book: { bookKey: 'airmeta:book:am-1002' } }])

    const response = await request('/charts/books-douban-top250/entries')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [
        { rank: 1, item: { mediaKey: 'airmeta:book:am-1001', title: '同名书', authors: ['作者'], held: false } },
        { rank: 2, item: { mediaKey: 'airmeta:book:am-1002', title: '同名书', authors: ['作者'], held: true } },
      ],
    })
  })

  it('serves Deezer charts by genre, with their totals [spec: music/discover/charts-by-genre]', async () => {
    const { request, deps } = fixture()
    expect(await (await request('/charts/albums-top')).json()).toMatchObject({
      id: 'albums-top',
      genres: true,
      source: 'deezer',
    })
    const response = await request('/charts/albums-top/entries?genre=152&pageSize=24')
    expect(deps.musicCharts.chart).toHaveBeenCalledExactlyOnceWith({
      kind: 'albums',
      genreId: 152,
      page: 1,
      pageSize: 24,
      language: 'en-US',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [{ rank: 1, item: { mediaKey: 'deezer:album:302127', title: 'Discovery', links: {} } }],
      pagination: { page: 1, pageSize: 24, totalItems: 93, totalPages: 4 },
    })
    await request('/charts/artists-top/entries')
    expect((await request('/charts/albums-new/entries')).status).toBe(200)

    expect((await request('/charts/albums-top/entries?genre=999')).status).toBe(422)
    expect((await request('/charts/albums-new/entries?genre=152')).status).toBe(422)
    expect((await request('/charts/album-editions-popular/entries?genre=152')).status).toBe(422)
  })

  it("serves a country's Apple Music chart, with its total [spec: music/discover/charts-by-country]", async () => {
    const { request, deps } = fixture()
    expect(await (await request('/charts/songs-country')).json()).toMatchObject({
      countries: true,
      source: 'applemusic',
    })
    const response = await request('/charts/albums-country/entries?country=cn')
    expect(deps.musicCountryCharts.chart).toHaveBeenCalledExactlyOnceWith({
      country: 'cn',
      kind: 'albums',
      page: 1,
      pageSize: 20,
      language: 'en-US',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [{ rank: 1, item: { mediaKey: 'applemusic:album:1440857781', provider: 'applemusic' } }],
      pagination: { totalItems: 100, totalPages: 5 },
    })
    await request('/charts/songs-country/entries?country=jp')

    expect((await request('/charts/albums-country/entries')).status).toBe(422)
    expect((await request('/charts/albums-country/entries?country=zz')).status).toBe(422)
    expect((await request('/charts/albums-top/entries?country=cn')).status).toBe(422)
  })

  it("serves a country's Spotify chart from kworb.net, but not for a country Spotify does not chart [spec: music/discover/charts-by-country]", async () => {
    const { request, deps } = fixture()
    const response = await request('/charts/songs-spotify/entries?country=jp&pageSize=20')
    expect(deps.spotifyCharts.chart).toHaveBeenCalledExactlyOnceWith({
      country: 'jp',
      page: 1,
      pageSize: 20,
      language: 'en-US',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [{ rank: 1, item: { mediaKey: 'kworb:track:t1', provider: 'kworb' } }],
      pagination: { totalItems: 100, totalPages: 5 },
    })
    expect((await request('/charts/songs-spotify/entries?country=cn')).status).toBe(422)
    expect((await request('/charts/songs-spotify/entries')).status).toBe(422)
    expect((await request('/charts/songs-spotify/entries?country=jp&pageSize=51')).status).toBe(422)
  })
})

describe('AirMeta list and detail languages', () => {
  const origin = 'https://airmeta.test'
  const mbid = '12345678-1234-4234-8234-123456789abc'
  const artistId = `mb-${mbid}`

  it.each([
    'zh-CN',
    'en-US',
  ] as const)('sends %s to music charts and the artist page [spec: music/discover/chart-detail-language]', async (language) => {
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      const { pathname } = new URL(String(input))
      if (pathname.startsWith('/api/music/charts/')) {
        return Response.json({ items: [], pagination: { page: 1, total: 0, totalPages: 1 } })
      }
      if (pathname.endsWith(artistId)) {
        return Response.json({
          airmetaId: artistId,
          identity: { id: artistId, aliases: [] },
          mbid,
          requestedId: artistId,
          degraded: false,
          name: 'Artist',
          imageUrl: null,
          thumbnailUrl: null,
          type: null,
          country: null,
          disambiguation: null,
          beginYear: null,
          endYear: null,
          genres: [],
          backgroundUrl: null,
          imageSource: null,
          biography: null,
          links: { deezerId: null, wikidataId: null },
          members: [],
          groups: [],
          listens: null,
        })
      }
      return Response.json({ requestedId: artistId, items: [] })
    })
    const charts = createAirMetaMusicCharts(origin, fetcher)
    const { request, deps } = fixture({
      musicCharts: charts.deezer,
      musicCountryCharts: charts.appleMusic,
      spotifyCharts: charts.spotify,
      listenBrainzCharts: charts.listenBrainz,
      musicDetail: createAirMetaMusicDetail(origin, fetcher),
      artistAlbums: { read: async () => ({ name: 'Artist', albums: [], photoUrl: null }) },
    })
    await deps.userSettings.set('user-1', 'metadata_language', language, 0)
    for (const path of [
      'artists-top/entries',
      'albums-new/entries',
      'songs-country/entries?country=cn',
      'songs-spotify/entries?country=jp',
      'album-editions-popular/entries',
    ]) {
      expect((await request(`/charts/${path}`)).status).toBe(200)
    }
    expect((await request(`/api/catalog/artists/airmeta:artist:${artistId}`)).status).toBe(200)

    const urls = fetcher.mock.calls.map(([url]) => new URL(String(url)))
    const detailLanguage = urls
      .find(({ pathname }) => pathname === `/api/music/artists/${artistId}`)
      ?.searchParams.get('lang')
    expect(detailLanguage).toBe(language)
    const lists = urls.filter(({ pathname }) => pathname.startsWith('/api/music/charts/'))
    expect(lists.map((url) => url.searchParams.get('lang'))).toEqual(Array(5).fill(detailLanguage))
  })

  it.each([
    'zh-CN',
    'en-US',
  ] as const)('sends %s to book charts, subjects and the work page [spec: books/discovery/discovery-detail-language]', async (language) => {
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      const { pathname } = new URL(String(input))
      return Response.json(
        pathname.endsWith('/ol-OL1W')
          ? bookWork()
          : {
              items: [],
              pagination: { page: 1, pageSize: 24, total: 0, totalPages: 1 },
            },
      )
    })
    const { request, deps } = fixture()
    Object.assign(deps, {
      composedBooks: createAirMetaBooks(origin, fetcher),
      bookLibraryRepo: { listFiles: async () => [] },
      memberStateRepo: { placesOf: async () => new Map() },
    })
    deps.metadataCloud.providers = async () => ['openlibrary', 'doubanbook']
    for (const path of [
      `/api/book-discovery?language=${language}`,
      `/api/catalog/books?subject=history&language=${language}`,
      `/charts/books-trending/entries?language=${language}`,
      `/charts/books-douban-top250/entries?language=${language}`,
      `/api/catalog/books/${bookKey}?language=${language}`,
    ]) {
      expect((await request(path)).status).toBe(200)
    }
    const urls = fetcher.mock.calls.map(([url]) => new URL(String(url)))
    const detailLanguage = urls.find(({ pathname }) => pathname === '/api/book/works/ol-OL1W')?.searchParams.get('lang')
    expect(detailLanguage).toBe(language)
    const charts = urls.filter(({ pathname }) => pathname.startsWith('/api/book/charts/'))
    const subjects = urls.filter((url) => url.pathname === '/api/book/works' && url.searchParams.has('subject'))
    expect(charts.map((url) => url.searchParams.get('lang'))).toEqual(
      Array(language === 'zh-CN' ? 5 : 3).fill(detailLanguage),
    )
    expect(subjects.map((url) => url.searchParams.get('lang'))).toEqual(Array(6).fill(detailLanguage))
  })
})
