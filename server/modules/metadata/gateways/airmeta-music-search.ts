import type {
  CatalogName,
  MusicAlbumSearchItem,
  MusicArtistSearchItem,
  MusicSongSearchItem,
} from '@shared/types/metadata'
import {
  type ComposedMultiSearch,
  type MetadataCloud,
  type MetadataRead,
  type MetadataReadOptions,
  type MultiSearchInput,
  MusicProviderError,
  type MusicSearchBatch,
  type MusicSearchInput,
  type MusicSearchPage,
  type RecordingEvidence,
  type RecordingQuery,
} from '../ports'
import { bookPageSchema } from './airmeta-books'
import { AIRMETA_ORIGIN, throwIfMetadataBusy } from './metadata-cloud'

interface Artwork {
  imageUrl: string | null
  thumbnailUrl: string | null
  fallbackImageUrl: string | null
}

interface Album extends Artwork {
  releaseStatuses?: string[]
  releaseGroup: string
  title: string
  names?: CatalogName[]
  artist: string
  artists: { mbid: string | null; name: string; names?: CatalogName[] }[]
  firstReleaseDate: string | null
  primaryType: string | null
  secondaryTypes: string[]
}

interface Artist extends Omit<MusicArtistSearchItem, 'mediaKey' | 'photoUrl'> {
  mbid: string
  imageUrl: string | null
  thumbnailUrl: string | null
}

interface Song extends Artwork {
  recording: string
  title: string
  names?: CatalogName[]
  isrcs?: string[]
  artists: { mbid: string | null; name: string; names?: CatalogName[] }[]
  length: number | null
  disambiguation: string | null
  album: { releaseGroup: string; title: string; year: string | null } | null
}

interface SearchPage<T> {
  items: T[]
  pagination: { page: number; total: number; totalPages: number }
  degraded: boolean
}

function albumKey(id: string) {
  return `musicbrainz:release-group:${id}`
}

function mapAlbum(item: Album): MusicAlbumSearchItem {
  return {
    mediaKey: albumKey(item.releaseGroup),
    provider: 'musicbrainz',
    resourceType: 'release-group',
    mbid: item.releaseGroup,
    releaseGroupMbid: item.releaseGroup,
    releaseStatuses: item.releaseStatuses,
    title: item.title,
    names: item.names,
    artist: item.artist || null,
    artists: item.artists.map(({ mbid, name, names }) => ({ id: mbid, name, names, joinPhrase: '' })),
    firstReleaseDate: item.firstReleaseDate,
    releaseDate: item.firstReleaseDate,
    releaseYear: item.firstReleaseDate?.slice(0, 4) ?? null,
    primaryType: item.primaryType,
    secondaryTypes: item.secondaryTypes,
    country: null,
    disambiguation: null,
    coverArt: {
      frontUrl: item.imageUrl ?? item.fallbackImageUrl,
      frontThumbnailUrl: item.thumbnailUrl ?? item.imageUrl ?? item.fallbackImageUrl,
      backUrl: null,
      backThumbnailUrl: null,
    },
  }
}

function albumQuery(input: MusicSearchInput): URLSearchParams {
  const query = new URLSearchParams({ page: String(input.page), pageSize: String(input.pageSize) })
  const filters = {
    q: [input.q, input.title].filter(Boolean).join(' ') || (input.genre || input.year ? undefined : input.artist),
    artistName: input.artist,
    genre: input.genre,
    year: input.year,
    type: input.releaseType,
  }
  for (const [name, value] of Object.entries(filters)) if (value) query.set(name, value)
  return query
}

function albumPage({ items, pagination, degraded }: SearchPage<Album>): MusicSearchPage {
  return {
    results: items.map(mapAlbum),
    page: pagination.page,
    totalResults: pagination.total,
    totalPages: pagination.totalPages,
    degraded,
  }
}

function mapArtist({ mbid, imageUrl, thumbnailUrl, ...artist }: Artist): MusicArtistSearchItem {
  return {
    ...artist,
    mediaKey: `musicbrainz:artist:${mbid}`,
    photoUrl: thumbnailUrl ?? imageUrl,
  }
}

function mapSong(item: Song): MusicSongSearchItem {
  return {
    mediaKey: `musicbrainz:recording:${item.recording}`,
    title: item.title,
    artists: item.artists.map(({ name }) => name),
    durationMs: item.length,
    disambiguation: item.disambiguation,
    album: item.album
      ? { mediaKey: albumKey(item.album.releaseGroup), title: item.album.title, releaseYear: item.album.year }
      : null,
    coverUrl: item.thumbnailUrl ?? item.imageUrl ?? item.fallbackImageUrl,
  }
}

async function fetchSearchJson<T>(
  origin: string,
  fetchImpl: typeof fetch,
  path: string,
  query: URLSearchParams,
  options?: MetadataReadOptions,
): Promise<T> {
  const url = new URL(`${path}?${query}`, origin)
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? 15_000)
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
  })
  await throwIfMetadataBusy(response, url, origin)
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 422)
      throw new MusicProviderError('Invalid music search query.', 400, 'INVALID_SEARCH_QUERY')
    throw new MusicProviderError(`Music search could not be read (${response.status})`, 502, 'MUSIC_SEARCH_FAILED')
  }
  if (path === '/api/music/recordings' && response.headers.get('x-cache')?.toLowerCase() === 'stale') {
    await response.body?.cancel()
    throw new MusicProviderError('Incomplete recording search.', 502, 'MUSIC_SEARCH_FAILED')
  }
  return (await response.json()) as T
}

export function createAirMetaMusicSearch(origin = AIRMETA_ORIGIN, fetchImpl: typeof fetch = fetch) {
  function read<T>(group: 'albums' | 'artists' | 'recordings', query: URLSearchParams, options?: MetadataReadOptions) {
    return fetchSearchJson<SearchPage<T>>(origin, fetchImpl, `/api/music/${group}`, query, options)
  }

  return {
    async albums(input: MusicSearchInput, options?: MetadataReadOptions) {
      return albumPage(await read<Album>('albums', albumQuery(input), options))
    },
    async artists(q: string, options?: MetadataReadOptions) {
      const { items, degraded } = await read<Artist>('artists', new URLSearchParams({ q, pageSize: '20' }), options)
      return { items: items.map(mapArtist), degraded }
    },
    async recordings(input: RecordingQuery, page: number, options?: MetadataReadOptions) {
      const params = new URLSearchParams(
        'isrc' in input ? { isrc: input.isrc } : { q: input.title, artistName: input.artist },
      )
      params.set('pageSize', '25')
      const results: RecordingEvidence[] = []

      params.set('page', String(page))
      const { items, pagination, degraded } = await read<Song>('recordings', params, options)
      if (
        degraded ||
        pagination.page !== page ||
        !Number.isInteger(pagination.totalPages) ||
        pagination.totalPages < 0 ||
        !Number.isSafeInteger(pagination.total) ||
        pagination.total < 0 ||
        (!items.length && pagination.total > 0)
      ) {
        throw new MusicProviderError('Incomplete recording search.', 502, 'MUSIC_SEARCH_FAILED')
      }

      for (const item of items)
        results.push({
          id: item.recording,
          title: item.title,
          names: item.names?.map((n) => n.value) ?? [],
          artists: item.artists.map((a) => ({ name: a.name, names: a.names?.map((n) => n.value) ?? [] })),
          durationMs: item.length,
          isrcs: item.isrcs ?? [],
          disambiguation: item.disambiguation,
        })
      return { items: results, total: pagination.total, totalPages: pagination.totalPages }
    },
    async songs(q: string, options?: MetadataReadOptions) {
      const { items, degraded } = await read<Song>('recordings', new URLSearchParams({ q, pageSize: '20' }), options)
      return { items: items.map(mapSong), degraded }
    },
  }
}

export function createAirMetaMusicAlbumBatch(
  cloud: Pick<MetadataCloud, 'batch'>,
  wait: (milliseconds: number) => Promise<void> = sleepFor,
): MusicSearchBatch {
  return {
    async albums(inputs, options) {
      const reads: MetadataRead[] = inputs.map((input) => ({ provider: 'music', path: `albums?${albumQuery(input)}` }))
      let answers = await cloud.batch(reads, options)
      if (answers.every((answer) => answer.unanswered)) {
        await wait((answers[0]?.retryAfterSeconds ?? 0) * 1000)
        answers = await cloud.batch(reads, options)
      }
      return answers.map((answer) => (answer.status === 200 ? albumPage(answer.body as SearchPage<Album>) : null))
    },
  }
}

function sleepFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function createAirMetaMultiSearch(
  origin = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
): ComposedMultiSearch {
  return {
    async search(input: MultiSearchInput, options?: MetadataReadOptions) {
      const query = new URLSearchParams({ q: input.q, pageSize: String(input.pageSize) })
      if (input.language) query.set('lang', input.language)
      if (input.exclude?.length) query.set('exclude', input.exclude.join(','))
      const body = await fetchSearchJson<{
        albums: SearchPage<Album>
        artists: SearchPage<Artist>
        recordings: SearchPage<Song>
        books: unknown
        degraded: boolean
      }>(origin, fetchImpl, '/api/search/multi', query, options)
      const books = bookPageSchema.safeParse(body.books)
      if (!books.success) {
        throw new MusicProviderError('Invalid multi search response.', 502, 'MUSIC_SEARCH_FAILED')
      }
      return {
        albums: { items: body.albums.items.map(mapAlbum), degraded: body.albums.degraded },
        artists: { items: body.artists.items.map(mapArtist), degraded: body.artists.degraded },
        songs: { items: body.recordings.items.map(mapSong), degraded: body.recordings.degraded },
        books: books.data,
        degraded: Boolean(body.degraded),
      }
    },
  }
}
