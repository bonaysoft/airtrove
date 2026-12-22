import { chartDefinitions } from '@server/modules/views'
import { MUSIC_CHART_COUNTRIES, MUSIC_CHART_GENRE_IDS } from '@shared/music-charts'
import { MUSIC_ID_SOURCES, MUSIC_ID_TYPES } from '@shared/types/metadata'

const amid = '[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const airMetaAddress = `(?:${amid}|[a-z]{2}-[A-Za-z0-9-]{1,64})`
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const string = { type: 'string' }
const links = { type: 'object', additionalProperties: { type: 'string', format: 'uri' } }
const strings = { type: 'array', items: string }
const query = (name: string, schema: object, required = false) => ({ name, in: 'query', required, schema })
const page = query('page', { type: 'integer', minimum: 1, default: 1 })
const pageSize = query('pageSize', { type: 'integer', minimum: 1, maximum: 60, default: 20 })
const screenPageSize = query('pageSize', { type: 'integer', const: 20, default: 20 })
const language = query('language', { type: 'string', minLength: 2, maxLength: 35 })
const extrasContext = query('context', {
  type: 'string',
  maxLength: 4000,
  description: 'The extrasContext core returned for this title, so extras need no second details read.',
})
const q = query('q', { type: 'string', minLength: 1, maxLength: 200 })

export function catalogPathParameter(operationId: string, name: string): object | undefined {
  if (name === 'chartId')
    return { name, in: 'path', required: true, schema: { type: 'string', enum: chartDefinitions.map(({ id }) => id) } }
  if (operationId === 'getMusicSourceItem') {
    const schema =
      name === 'source'
        ? { type: 'string', enum: MUSIC_ID_SOURCES }
        : name === 'type'
          ? { type: 'string', enum: MUSIC_ID_TYPES }
          : { type: 'string', pattern: '^[0-9A-Za-z]{1,22}$', description: 'The id on the music service.' }
    return { name, in: 'path', required: true, schema }
  }
  if (name === 'id' && (operationId === 'getBookAuthor' || operationId === 'listBookAuthorWorks')) {
    return {
      name,
      in: 'path',
      required: true,
      schema: {
        type: 'string',
        pattern: `^(?:${airMetaAddress}|OL[0-9]+A|douban-[1-9][0-9]{0,15})$`,
        description: 'An AirMeta author id, an Open Library author id, or `douban-<id>` for a Douban author.',
      },
    }
  }
  if (name !== 'mediaKey') return undefined
  const airmeta = (kind: string) => `airmeta:${kind}:${airMetaAddress}`
  const edition = 'musicbrainz:release:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
  const patterns: Record<string, string> = {
    getBook: `(?:${airmeta('book')}|openlibrary:work:OL[0-9]+W|isbn:book:97[89][0-9]{10}|doubanbook:book:[0-9]+)`,
    listBookEditions: airmeta('book'),
    getBookEdition: 'openlibrary:edition:OL[0-9]+M',
    getAlbum: airmeta('album'),
    listAlbumEditions: airmeta('album'),
    getAlbumEdition: edition,
    listAlbumEditionDiscs: edition,
    getAlbumEditionDisc: edition,
    listAlbumDiscTracks: edition,
    getAlbumDiscTrack: edition,
    getRecording: airmeta('song'),
    getMusicArtist: airmeta('artist'),
  }
  const pattern = patterns[operationId]
  if (!pattern) return undefined
  return { name, in: 'path', required: true, schema: { type: 'string', minLength: 1, pattern: `^${pattern}$` } }
}

export function catalogQueryParameters(operationId: string): object[] | undefined {
  if (operationId === 'listCatalogItems')
    return [
      { ...q, required: true },
      query('types', {
        type: 'string',
        enum: ['movie', 'series', 'movie,series', 'series,movie'],
        default: 'movie,series',
      }),
      language,
      page,
      screenPageSize,
    ]
  if (operationId === 'listMovies' || operationId === 'listSeries')
    return [
      q,
      language,
      page,
      screenPageSize,
      query('orderBy', { type: 'string', enum: ['popularity desc', 'rating desc', 'releaseDate desc'] }),
      query('genreId', { type: 'integer', minimum: 1 }),
      query('originCountry', { type: 'string', pattern: '^[A-Z]{2}$' }),
      query('year', { type: 'integer', minimum: 1900, maximum: new Date().getUTCFullYear() + 2 }),
      query('ratingGte', { type: 'number', minimum: 0, maximum: 10 }),
    ]
  if (operationId === 'listPeople') return [{ ...q, required: true }, language]
  if (operationId === 'listMusicArtists' || operationId === 'listSongs') return [{ ...q, required: true }]
  if (operationId === 'listGenres')
    return [query('mediaType', { type: 'string', enum: ['movie', 'series'] }, true), language]
  if (operationId === 'listBooks')
    return [
      q,
      query('subject', { type: 'string', minLength: 1 }),
      query('author', { type: 'string', minLength: 1, maxLength: 300 }),
      { ...language, description: 'Language for preparing book details on a subject list.' },
      page,
      pageSize,
    ]
  if (operationId === 'getBookDiscover') return [language]
  if (operationId === 'listBookEditionsByIsbn')
    return [query('isbn', { type: 'string', pattern: '^(?:[0-9]{9}[0-9Xx]|[0-9]{13})$' }, true), language]
  if (operationId === 'listAlbums')
    return [
      query('q', { type: 'string', minLength: 1, maxLength: 256 }),
      query('artist', { type: 'string', minLength: 1, maxLength: 256 }),
      query('title', { type: 'string', minLength: 1, maxLength: 256 }),
      query('genre', { type: 'string', enum: ['rock', 'jazz', 'electronic', 'hip-hop', 'classical', 'pop', 'metal'] }),
      query('releaseType', { type: 'string', enum: ['album', 'ep', 'single'], default: 'album' }),
      query('year', { type: 'string', pattern: '^(19|20)\\d{2}$' }),
      page,
      query('pageSize', { type: 'integer', minimum: 1, maximum: 25, default: 20 }),
    ]
  if (operationId === 'listBookAuthorWorks')
    return [page, pageSize, query('includeHeld', { type: 'string', const: 'true' })]
  if (operationId === 'listBookEditions' || operationId === 'listAlbumEditions') return [page, pageSize]
  if (operationId === 'getAlbum')
    return [
      query('edition', {
        type: 'string',
        enum: ['embed', 'link'],
        default: 'embed',
        description:
          'link leaves the preferred edition out (preferredEdition is null and aliases are empty) and links to it as links.preferredEdition, so the album is read in one AirMeta request.',
      }),
    ]
  if (operationId === 'listChartEntries')
    return [
      query('period', { type: 'string', enum: ['day', 'week', 'month', 'year', 'all'] }),
      query('genre', { type: 'integer', enum: [0, ...MUSIC_CHART_GENRE_IDS] }),
      query('country', { type: 'string', enum: [...MUSIC_CHART_COUNTRIES] }),
      language,
      page,
      query('pageSize', {
        type: 'integer',
        minimum: 1,
        maximum: 60,
        default: 20,
        description: 'Music charts support at most 50 entries per page.',
      }),
    ]
  if (['getMovie', 'getSeries', 'listMovieWatchLinks', 'listSeriesWatchLinks'].includes(operationId)) {
    return [language, query('watchRegion', { type: 'string', pattern: '^[A-Z]{2}$', default: 'US' })]
  }
  if (operationId === 'getPerson')
    return [
      language,
      query('include', {
        type: 'string',
        enum: ['credits'],
        description: 'Embed cast and directing credits in the profile response so the person page reads TMDB once.',
      }),
    ]
  if (operationId === 'getMovieExtras' || operationId === 'getSeriesExtras') return [language, extrasContext]
  if (
    [
      'getBook',
      'getBookAuthor',
      'getBookEdition',
      'listPersonCredits',
      'listSeriesSeasons',
      'getSeriesSeason',
      'listSeasonEpisodes',
      'getSeriesEpisode',
    ].includes(operationId)
  )
    return [language]
  return undefined
}

function list(name: string) {
  return { type: 'object', required: ['items'], properties: { items: { type: 'array', items: ref(name) } } }
}

function musicSearch<T extends { properties: object }>(schema: T) {
  return {
    ...schema,
    properties: {
      ...schema.properties,
      degraded: { type: 'boolean', description: 'Some optional upstream search or artwork data could not be read.' },
    },
  }
}

function paginated(name: string) {
  return {
    type: 'object',
    required: ['items', 'pagination'],
    properties: {
      items: { type: 'array', items: ref(name) },
      pagination: {
        type: 'object',
        required: ['page', 'pageSize'],
        description: 'Exact totals are included only when the provider supplies them; absence never means zero.',
        properties: {
          page: { type: 'integer', minimum: 1 },
          pageSize: { type: 'integer', minimum: 1 },
          totalItems: { type: 'integer', minimum: 0 },
          totalPages: { type: 'integer', minimum: 0 },
        },
      },
    },
  }
}

const musicSummary = (resourceType: 'album' | 'edition' | 'song') => ({
  allOf: [
    ref('MusicCatalogSummary'),
    { type: 'object', properties: { resourceType: { type: 'string', const: resourceType }, links } },
  ],
})

export function catalogSchemas() {
  return {
    MovieSummary: {
      allOf: [
        ref('ScreenTitleSummary'),
        { type: 'object', required: ['mediaKey', 'links'], properties: { kind: { type: 'string', const: 'movie' } } },
      ],
    },
    SeriesSummary: {
      allOf: [
        ref('ScreenTitleSummary'),
        { type: 'object', required: ['mediaKey', 'links'], properties: { kind: { type: 'string', const: 'tv' } } },
      ],
    },
    Movie: { allOf: [ref('ScreenTitleDetails'), ref('MovieSummary')] },
    Series: { allOf: [ref('ScreenTitleDetails'), ref('SeriesSummary')] },
    ScreenTitleExtras: {
      type: 'object',
      additionalProperties: false,
      required: ['collection', 'directorFilms', 'externalRatings'],
      properties: {
        collection: { anyOf: [ref('MediaCollection'), { type: 'null' }] },
        directorFilms: { type: 'array', items: ref('ScreenTitleSummary') },
        externalRatings: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['source', 'value', 'url'],
            properties: {
              source: { type: 'string', enum: ['imdb', 'rottenTomatoes', 'metacritic', 'bangumi'] },
              value: string,
              url: { type: ['string', 'null'], format: 'uri' },
            },
          },
        },
        logoUrl: {
          type: 'string',
          format: 'uri',
          description: 'Logo resolved from original-language TMDB images or fanart.tv when core had no preferred logo.',
        },
        title: {
          type: 'string',
          description:
            'Localized title override (such as Bangumi’s Chinese title for an anime without a Chinese TMDB title).',
        },
      },
    },
    MoviePage: paginated('MovieSummary'),
    SeriesPage: paginated('SeriesSummary'),
    CatalogItem: { oneOf: [ref('MovieSummary'), ref('SeriesSummary')] },
    CatalogItemPage: paginated('CatalogItem'),
    SeriesSeasonCollection: list('SeriesSeasonSummary'),
    SeriesEpisodeCollection: list('SeriesEpisode'),
    PersonCredit: {
      type: 'object',
      required: ['kind', 'role', 'media'],
      properties: {
        kind: { type: 'string', enum: ['cast', 'crew'] },
        role: {
          type: ['string', 'null'],
          description: 'The character played (cast), or the job (crew: Director).',
        },
        media: ref('CatalogItem'),
      },
    },
    PersonSummary: {
      type: 'object',
      required: ['id', 'name', 'knownForDepartment', 'portraitUrl', 'knownFor', 'links'],
      properties: {
        id: { type: 'integer', minimum: 1 },
        name: string,
        knownForDepartment: { type: ['string', 'null'] },
        portraitUrl: { type: ['string', 'null'], format: 'uri' },
        knownFor: strings,
        links,
      },
    },
    PersonSummaryCollection: list('PersonSummary'),
    PersonCreditCollection: list('PersonCredit'),
    BookSummary: {
      allOf: [
        ref('BookMetadata'),
        {
          type: 'object',
          properties: {
            mediaKey: {
              type: 'string',
              pattern: `^(?:airmeta:book:${amid}|openlibrary:work:OL[0-9]+W|isbn:book:97[89][0-9]{10}|doubanbook:book:[0-9]+)$`,
            },
            held: {
              type: 'boolean',
              description:
                'Whether the library holds this mediaKey. Always returned for Douban chart entries, including Discover shelves.',
            },
          },
        },
      ],
    },
    Book: {
      allOf: [
        ref('BookSummary'),
        { type: 'object', required: ['description', 'covers', 'workKey', 'editionKey', 'editions', 'links'] },
      ],
    },
    BookEdition: {
      allOf: [
        ref('BookMetadata'),
        {
          type: 'object',
          required: ['description', 'covers', 'workKey', 'editionKey', 'editions', 'links'],
          properties: { mediaKey: { type: 'string', pattern: '^openlibrary:edition:OL[0-9]+M$' } },
        },
      ],
    },
    BookEditionPage: paginated('BookEditionSummary'),
    BookAuthor: {
      type: 'object',
      required: ['id', 'name', 'alternateNames', 'photoUrl', 'birthYear', 'deathYear', 'biography', 'links'],
      properties: {
        id: {
          type: 'string',
          pattern: `^${amid}$`,
          description: 'The AirMeta UUIDv7 of the author.',
        },
        name: string,
        alternateNames: strings,
        photoUrl: { type: ['string', 'null'], format: 'uri-reference' },
        birthYear: { type: ['integer', 'null'] },
        deathYear: { type: ['integer', 'null'] },
        biography: {
          oneOf: [
            { type: 'null' },
            {
              type: 'object',
              required: ['text', 'source', 'url'],
              properties: {
                text: string,
                source: { type: 'string', enum: ['wikipedia', 'doubanbook', 'openlibrary'] },
                url: { type: ['string', 'null'], format: 'uri' },
              },
            },
          ],
        },
        links,
      },
    },
    BookEditionCollection: list('BookEdition'),
    MusicExternalIds: {
      type: 'array',
      description:
        'Known identifiers from all sources, or [] when none are known. For source `musicbrainz`, type can be `artist`, `recording` or `release-group`.',
      items: {
        type: 'object',
        required: ['source', 'type', 'id'],
        properties: { source: string, type: string, id: string },
      },
    },
    MusicArtistCredit: {
      type: 'object',
      required: ['id', 'name', 'joinPhrase'],
      properties: {
        id: { type: ['string', 'null'] },
        name: string,
        joinPhrase: string,
        externalIds: ref('MusicExternalIds'),
      },
    },
    AlbumSummary: musicSummary('album'),
    AlbumEditionSummary: musicSummary('edition'),
    RecordingSummary: musicSummary('song'),
    Album: {
      allOf: [
        ref('AlbumSummary'),
        {
          type: 'object',
          required: ['externalIds', 'aliases', 'preferredEdition', 'links'],
          properties: {
            externalIds: ref('MusicExternalIds'),
            aliases: { type: 'array', items: ref('MusicAlias') },
            preferredEdition: { anyOf: [ref('AlbumEdition'), { type: 'null' }] },
            links,
          },
        },
      ],
    },
    AlbumEdition: {
      allOf: [
        ref('AlbumEditionSummary'),
        {
          type: 'object',
          required: ['albumMediaKey', 'externalIds', 'aliases', 'formats', 'barcode', 'status', 'discs', 'links'],
          properties: {
            albumMediaKey: string,
            externalIds: ref('MusicExternalIds'),
            aliases: { type: 'array', items: ref('MusicAlias') },
            formats: strings,
            barcode: { type: ['string', 'null'] },
            status: { type: ['string', 'null'] },
            discs: { type: 'array', items: ref('MusicMedium') },
            links,
          },
        },
      ],
    },
    MusicAlias: {
      type: 'object',
      required: ['name', 'locale', 'primary', 'type'],
      properties: {
        name: string,
        locale: { type: ['string', 'null'] },
        primary: { type: 'boolean' },
        type: { type: ['string', 'null'] },
      },
    },
    AlbumPage: musicSearch(paginated('AlbumSummary')),
    AlbumEditionReference: {
      type: 'object',
      required: ['mediaKey', 'mbid', 'title', 'date', 'country', 'status', 'barcode', 'formats'],
      properties: {
        mediaKey: string,
        mbid: string,
        title: string,
        trackCount: { type: ['integer', 'null'], minimum: 0 },
        date: { type: ['string', 'null'] },
        country: { type: ['string', 'null'] },
        status: { type: ['string', 'null'] },
        barcode: { type: ['string', 'null'] },
        formats: strings,
        links,
      },
    },
    AlbumEditionPage: paginated('AlbumEditionReference'),
    MusicTrack: {
      type: 'object',
      required: ['position', 'number', 'title', 'lengthMs', 'externalIds', 'songKey', 'isrcs'],
      properties: {
        position: { type: 'integer', minimum: 1 },
        number: { type: ['string', 'null'] },
        title: string,
        lengthMs: { type: ['integer', 'null'], minimum: 0 },
        names: {
          type: 'array',
          items: {
            type: 'object',
            required: ['value'],
            properties: {
              value: string,
              locale: { type: ['string', 'null'] },
              primary: { type: ['boolean', 'null'] },
              source: string,
            },
          },
        },
        artists: { type: 'array', items: ref('MusicArtistCredit') },
        externalIds: ref('MusicExternalIds'),
        songKey: { type: ['string', 'null'], description: '`airmeta:song:<id>`, the song this track plays.' },
        isrcs: strings,
        links,
      },
    },
    MusicMedium: {
      type: 'object',
      required: ['position', 'format', 'title', 'trackCount', 'tracks'],
      properties: {
        position: { type: 'integer', minimum: 1 },
        format: { type: ['string', 'null'] },
        title: { type: ['string', 'null'] },
        trackCount: { type: 'integer', minimum: 0 },
        tracks: { type: 'array', items: ref('MusicTrack') },
        links,
      },
    },
    AlbumDiscCollection: list('MusicMedium'),
    AlbumTrackCollection: list('MusicTrack'),
    MusicArtistSearchCollection: musicSearch(list('MusicArtistSearchItem')),
    MusicArtistSearchItem: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey', 'name', 'type', 'country', 'disambiguation', 'photoUrl'],
      properties: {
        mediaKey: { type: 'string', description: '`airmeta:artist:<id>`; request it to follow the artist.' },
        name: { type: 'string' },
        names: {
          type: 'array',
          description: "The artist's other writings and aliases, as the catalog gives them.",
          items: {
            type: 'object',
            required: ['value'],
            properties: {
              value: { type: 'string' },
              locale: { type: ['string', 'null'] },
              primary: { type: ['boolean', 'null'] },
              source: { type: 'string' },
            },
          },
        },
        type: { type: ['string', 'null'] },
        country: { type: ['string', 'null'] },
        disambiguation: { type: ['string', 'null'] },
        photoUrl: {
          type: ['string', 'null'],
          format: 'uri',
          description: "The artist's photo (Deezer's, by name), or null when none is known.",
        },
      },
    },
    SongSearchCollection: musicSearch(list('SongSearchItem')),
    SongSearchItem: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey', 'title', 'artists', 'durationMs', 'disambiguation', 'album', 'coverUrl'],
      properties: {
        mediaKey: { type: 'string', description: '`airmeta:song:<id>`; request it to get the song.' },
        title: { type: 'string' },
        artists: { type: 'array', items: { type: 'string' } },
        durationMs: { type: ['integer', 'null'], minimum: 0 },
        disambiguation: { type: ['string', 'null'] },
        album: {
          description: 'The album the song is filed under when it is got.',
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['mediaKey', 'title', 'releaseYear'],
              properties: {
                mediaKey: { type: 'string' },
                title: { type: 'string' },
                releaseYear: { type: ['string', 'null'] },
              },
            },
            { type: 'null' },
          ],
        },
        coverUrl: {
          type: ['string', 'null'],
          format: 'uri',
          description:
            "The cover of the album the song is filed under: Deezer's when Deezer has that album by that artist, else the Cover Art Archive's; null without an album.",
        },
      },
    },
    MusicArtist: {
      type: 'object',
      required: [
        'mediaKey',
        'id',
        'externalIds',
        'name',
        'type',
        'country',
        'disambiguation',
        'beginYear',
        'endYear',
        'genres',
        'photoUrl',
        'biography',
        'albums',
        'links',
      ],
      properties: {
        mediaKey: string,
        id: { type: 'string', description: 'The AirMeta artist id.' },
        externalIds: ref('MusicExternalIds'),
        name: string,
        type: { type: ['string', 'null'] },
        country: { type: ['string', 'null'] },
        disambiguation: { type: ['string', 'null'] },
        beginYear: { type: ['string', 'null'] },
        endYear: { type: ['string', 'null'] },
        genres: strings,
        photoUrl: { type: ['string', 'null'], format: 'uri' },
        biography: {
          type: ['object', 'null'],
          required: ['summary', 'url'],
          properties: { summary: string, url: { type: 'string', format: 'uri' } },
        },
        albums: {
          type: 'array',
          description:
            'Every official release group of the artist, newest first: albums, singles and EPs, compilations, live albums, soundtracks, remixes and the releases another artist leads.',
          items: ref('ArtistRelease'),
        },
        essentialAlbums: {
          type: 'array',
          description: "Up to six of the artist's own studio albums that ListenBrainz counts, most listened first.",
          items: ref('ArtistRelease'),
        },
        topTracks: {
          type: 'array',
          description:
            "Up to 50 of the artist's most listened songs, in ListenBrainz's order; empty when it cannot rank them.",
          items: ref('ArtistTopTrack'),
        },
        members: { type: 'array', description: "A band's members.", items: ref('ArtistLink') },
        groups: { type: 'array', description: 'The bands a musician plays in.', items: ref('ArtistLink') },
        listens: {
          description: "ListenBrainz's all-time totals for the artist, or null when it has none.",
          anyOf: [
            {
              type: 'object',
              required: ['listenCount', 'listenerCount'],
              properties: {
                listenCount: { type: 'integer', minimum: 0 },
                listenerCount: { type: ['integer', 'null'], minimum: 0 },
              },
            },
            { type: 'null' },
          ],
        },
        links,
      },
    },
    ArtistRelease: {
      allOf: [
        ref('AlbumSummary'),
        {
          type: 'object',
          required: ['appearance', 'listenCount'],
          properties: {
            appearance: { type: 'boolean', description: 'Another artist leads the release.' },
            listenCount: {
              type: ['integer', 'null'],
              minimum: 0,
              description: "ListenBrainz's all-time listens, or null when it has not counted the release.",
            },
          },
        },
      ],
    },
    ArtistLink: {
      type: 'object',
      required: ['mediaKey', 'id', 'name', 'beginYear', 'endYear', 'ended'],
      properties: {
        mediaKey: { type: 'string', description: '`airmeta:artist:<id>`.' },
        id: string,
        name: string,
        beginYear: { type: ['integer', 'null'] },
        endYear: { type: ['integer', 'null'] },
        ended: { type: 'boolean' },
      },
    },
    ArtistTopTrack: {
      type: 'object',
      required: ['mediaKey', 'title', 'artist', 'durationMs', 'listenCount', 'albumTitle', 'coverUrl', 'thumbnailUrl'],
      properties: {
        mediaKey: { type: 'string', description: '`airmeta:song:<id>`; request it to get the song.' },
        title: string,
        artist: string,
        durationMs: { type: ['integer', 'null'], minimum: 0 },
        listenCount: { type: 'integer', minimum: 0 },
        albumTitle: { type: ['string', 'null'] },
        coverUrl: { type: ['string', 'null'], format: 'uri' },
        thumbnailUrl: { type: ['string', 'null'], format: 'uri' },
      },
    },
    Recording: {
      type: 'object',
      required: [
        'mediaKey',
        'externalIds',
        'title',
        'artists',
        'durationMs',
        'isrcs',
        'albumEditions',
        'album',
        'links',
      ],
      properties: {
        mediaKey: string,
        externalIds: ref('MusicExternalIds'),
        title: string,
        artists: { type: 'array', items: ref('MusicArtistCredit') },
        durationMs: { type: ['integer', 'null'], minimum: 0 },
        isrcs: strings,
        links,
        album: {
          description: 'The album the song is filed under when it is got.',
          oneOf: [{ type: 'null' }, ref('RecordingAlbum')],
        },
        albumEditions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['mediaKey', 'title', 'links'],
            properties: { mediaKey: string, title: string, links },
          },
        },
      },
    },
    RecordingAlbum: {
      type: 'object',
      required: ['mediaKey', 'albumId', 'title', 'primaryType', 'releaseYear', 'coverArt', 'links'],
      properties: {
        mediaKey: string,
        albumId: { type: 'string', description: 'The AirMeta album id.' },
        title: string,
        primaryType: { type: ['string', 'null'] },
        releaseYear: { type: ['string', 'null'] },
        coverArt: {
          type: 'object',
          required: ['frontUrl', 'frontThumbnailUrl', 'backUrl', 'backThumbnailUrl'],
          properties: {
            frontUrl: { type: ['string', 'null'] },
            frontThumbnailUrl: { type: ['string', 'null'] },
            backUrl: { type: ['string', 'null'] },
            backThumbnailUrl: { type: ['string', 'null'] },
          },
        },
        links,
      },
    },
    MusicSourceItem: {
      type: 'object',
      required: ['source', 'type', 'id', 'airmeta', 'title', 'artist', 'sourceUrl', 'links'],
      properties: {
        source: { type: 'string', enum: MUSIC_ID_SOURCES },
        type: { type: 'string', enum: MUSIC_ID_TYPES },
        id: string,
        airmeta: {
          description: 'The AirMeta ids of the item; null while AirMeta has not identified it.',
          oneOf: [
            { type: 'null' },
            {
              type: 'object',
              required: ['song', 'album', 'artist'],
              properties: {
                song: { type: ['string', 'null'] },
                album: { type: ['string', 'null'] },
                artist: { type: ['string', 'null'] },
              },
            },
          ],
        },
        title: { type: ['string', 'null'] },
        artist: { type: ['string', 'null'] },
        sourceUrl: { type: 'string', format: 'uri' },
        links,
      },
    },
    Chart: {
      type: 'object',
      required: ['id', 'title', 'itemTypes', 'periods', 'source', 'links'],
      properties: {
        id: { type: 'string', enum: chartDefinitions.map(({ id }) => id) },
        title: string,
        itemTypes: strings,
        periods: strings,
        defaultPeriod: string,
        genres: { type: 'boolean', description: 'The chart takes a Deezer genre id as genre.' },
        countries: { type: 'boolean', description: 'The chart needs a country, by its two-letter storefront code.' },
        source: {
          type: 'string',
          enum: ['tmdb', 'openlibrary', 'listenbrainz', 'deezer', 'applemusic', 'kworb', 'doubanbook'],
        },
        links,
      },
    },
    ChartCollection: list('Chart'),
    ChartEntry: {
      type: 'object',
      required: ['rank', 'item'],
      properties: {
        rank: { type: 'integer', minimum: 1 },
        item: {
          oneOf: [
            ref('MovieSummary'),
            ref('SeriesSummary'),
            ref('BookSummary'),
            ref('AlbumEditionSummary'),
            ref('RecordingSummary'),
            ref('MusicChartItem'),
          ],
        },
      },
    },
    ChartEntryPage: paginated('ChartEntry'),
    MusicChartItem: {
      type: 'object',
      description:
        'A Deezer, Apple Music, Spotify (kworb.net) or ListenBrainz chart entry. pageKey names its AirMeta song, album or artist when AirMeta has identified it, else its id on its source (see /music-source-items).',
      required: [
        'mediaKey',
        'provider',
        'resourceType',
        'pageKey',
        'title',
        'artist',
        'albumTitle',
        'releaseType',
        'releaseDate',
        'explicit',
        'imageUrl',
        'thumbnailUrl',
        'standing',
        'links',
      ],
      properties: {
        mediaKey: {
          type: 'string',
          pattern:
            '^(deezer:(album|track|artist):\\d+|applemusic:(album|track):\\d+|kworb:track:[A-Za-z0-9]+|listenbrainz:(album|track):[0-9a-f-]+)$',
        },
        provider: { type: 'string', enum: ['deezer', 'applemusic', 'kworb', 'listenbrainz'] },
        resourceType: { type: 'string', enum: ['album', 'track', 'artist'] },
        pageKey: {
          type: 'string',
          description:
            'The AirMeta key of what the entry is (a song, an album, an artist), or its source’s key while AirMeta has not identified it. Unidentified ListenBrainz albums link to their MusicBrainz release as an edition.',
          pattern: `^(airmeta:(song|album|artist):${amid}|listenbrainz:track:[0-9a-fA-F-]{36}|musicbrainz:release:[0-9a-f-]{36}|(deezer|applemusic):(album|track|artist):\\d+|spotify:track:[A-Za-z0-9]{22})$`,
        },
        title: string,
        artist: { type: ['string', 'null'] },
        albumTitle: { type: ['string', 'null'] },
        releaseType: { type: ['string', 'null'], enum: ['album', 'ep', 'single', null] },
        releaseDate: { type: ['string', 'null'], format: 'date' },
        rank: { type: 'integer', minimum: 1 },
        releaseMbid: { type: ['string', 'null'], format: 'uuid' },
        listenCount: { type: ['integer', 'null'], minimum: 0 },
        explicit: { type: 'boolean' },
        imageUrl: { type: ['string', 'null'], format: 'uri' },
        thumbnailUrl: { type: ['string', 'null'], format: 'uri' },
        standing: {
          type: ['object', 'null'],
          description: 'How the song is moving on a chart that says so (Spotify, through kworb.net); null otherwise.',
          required: ['move', 'entry', 'days', 'peak', 'streams'],
          properties: {
            move: {
              type: ['integer', 'null'],
              description: 'Places up (positive) or down; null for a new or returning song.',
            },
            entry: { type: ['string', 'null'], enum: ['new', 'returning', null] },
            days: { type: 'integer', minimum: 1 },
            peak: { type: 'integer', minimum: 1 },
            streams: { type: ['integer', 'null'], minimum: 0 },
          },
        },
        links,
      },
    },
  }
}
