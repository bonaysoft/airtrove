import {
  airMetaKey,
  buildMediaKey,
  buildTmdbMediaKey,
  parseAirMetaKey,
  parseMediaKey,
  parseTmdbMediaKey,
} from '@shared/media-key'
import type { BookFormat } from '@shared/types/library'

export const PROVIDERS = {
  tmdbMovie: 'tmdb-movie',
  tmdbTv: 'tmdb-tv',
  imdb: 'imdb',
  airmetaArtist: 'airmeta-artist',
  airmetaAlbum: 'airmeta-album',
  airmetaSong: 'airmeta-song',
  airmetaStandaloneSong: 'airmeta-standalone-song',
  airmetaAlbumTrack: 'airmeta-album-track',
  airmetaBook: 'airmeta-book',
  airmetaAuthor: 'airmeta-author',
  musicbrainzArtist: 'musicbrainz-artist',
  musicbrainzReleaseGroup: 'musicbrainz-release-group',
  musicbrainzRelease: 'musicbrainz-release',
  musicbrainzRecording: 'musicbrainz-recording',
  doubanFilm: 'douban-film',
  letterboxdFilm: 'letterboxd-film',
} as const

const AUDIOBOOK = '-audiobook'

export type CatalogItemType =
  | 'Movie'
  | 'Series'
  | 'Season'
  | 'Episode'
  | 'MusicArtist'
  | 'MusicAlbum'
  | 'Audio'
  | 'Person'
  | 'Book'
  | 'AudioBook'

export interface ExternalId {
  provider: string
  externalId: string
}

export type CatalogKey =
  | { type: Exclude<CatalogItemType, 'Season' | 'Episode'>; provider: string; externalId: string }
  | { type: 'Season'; series: ExternalId; seasonNumber: number }
  | { type: 'Episode'; series: ExternalId; seasonNumber: number; episodeNumber: number }

export function movieKey(tmdbId: number): CatalogKey {
  return { type: 'Movie', provider: PROVIDERS.tmdbMovie, externalId: String(tmdbId) }
}

export function seriesKey(tmdbId: number): CatalogKey & { type: 'Series' } {
  return { type: 'Series', provider: PROVIDERS.tmdbTv, externalId: String(tmdbId) }
}

export function episodeKey(tmdbId: number, seasonNumber: number, episodeNumber: number): CatalogKey {
  return {
    type: 'Episode',
    series: { provider: PROVIDERS.tmdbTv, externalId: String(tmdbId) },
    seasonNumber,
    episodeNumber,
  }
}

export function artistKey(airmetaId: string): CatalogKey {
  return { type: 'MusicArtist', provider: PROVIDERS.airmetaArtist, externalId: airmetaId }
}

export function authorKey(airmetaId: string): CatalogKey {
  return { type: 'Person', provider: PROVIDERS.airmetaAuthor, externalId: airmetaId }
}

export function albumKey(airmetaId: string): CatalogKey {
  return { type: 'MusicAlbum', provider: PROVIDERS.airmetaAlbum, externalId: airmetaId }
}

export function songItemKey(airmetaId: string): CatalogKey {
  return { type: 'Audio', provider: PROVIDERS.airmetaSong, externalId: airmetaId }
}

export function albumTrackKey(albumId: string, discNumber: number, position: number | string): CatalogKey {
  return { type: 'Audio', provider: PROVIDERS.airmetaAlbumTrack, externalId: `${albumId}/${discNumber}/${position}` }
}

export function bookKey(mediaKey: string, format: BookFormat): CatalogKey | null {
  const key = parseAirMetaKey(mediaKey)
  if (key?.kind !== 'book') return null
  return format === 'audiobook'
    ? { type: 'AudioBook', provider: `${PROVIDERS.airmetaBook}${AUDIOBOOK}`, externalId: key.id }
    : { type: 'Book', provider: PROVIDERS.airmetaBook, externalId: key.id }
}

export function bookOfExternalId(id: ExternalId): { mediaKey: string; format: BookFormat } | null {
  if (id.provider === PROVIDERS.airmetaBook) return { mediaKey: airMetaKey('book', id.externalId), format: 'ebook' }
  if (id.provider === `${PROVIDERS.airmetaBook}${AUDIOBOOK}`)
    return { mediaKey: airMetaKey('book', id.externalId), format: 'audiobook' }
  return null
}

export const BOOK_ITEM_PROVIDERS: readonly string[] = [PROVIDERS.airmetaBook, `${PROVIDERS.airmetaBook}${AUDIOBOOK}`]

const LEGACY_BOOK_PROVIDERS: Record<string, string> = { 'douban-book': 'doubanbook', isbn: 'isbn' }

export const LEGACY_BOOK_ITEM_PROVIDERS: readonly string[] = Object.keys(LEGACY_BOOK_PROVIDERS).flatMap((provider) => [
  provider,
  `${provider}${AUDIOBOOK}`,
])

export function legacyBookOfExternalId(id: ExternalId): { mediaKey: string; format: BookFormat } | null {
  const format: BookFormat = id.provider.endsWith(AUDIOBOOK) ? 'audiobook' : 'ebook'
  const source = LEGACY_BOOK_PROVIDERS[format === 'audiobook' ? id.provider.slice(0, -AUDIOBOOK.length) : id.provider]
  return source ? { mediaKey: `${source}:book:${id.externalId}`, format } : null
}

export function platformSongKey(platform: string, externalId: string): CatalogKey {
  return { type: 'Audio', provider: `${platform}-track`, externalId }
}

export function platformAlbumKey(platform: string, externalId: string): CatalogKey {
  return { type: 'MusicAlbum', provider: `${platform}-album`, externalId }
}

export function platformOfProvider(provider: string): string | null {
  const match = /^(.+)-(track|album)$/.exec(provider)
  return match?.[1] && !match[1].startsWith('musicbrainz') && !match[1].startsWith('airmeta') ? match[1] : null
}

export const MARKED_WORK_TYPES = ['Movie', 'Series', 'MusicAlbum', 'Book'] as const
export type MarkedWorkType = (typeof MARKED_WORK_TYPES)[number]

export const WORK_KEY_PROVIDERS: Record<MarkedWorkType, readonly string[]> = {
  Movie: [PROVIDERS.tmdbMovie],
  Series: [PROVIDERS.tmdbTv],
  MusicAlbum: [PROVIDERS.airmetaAlbum],
  Book: [PROVIDERS.airmetaBook],
}

export function workMediaKey(type: MarkedWorkType, id: ExternalId): string | null {
  if (!WORK_KEY_PROVIDERS[type].includes(id.provider)) return null
  if (type === 'Movie' || type === 'Series') {
    const tmdbId = Number(id.externalId)
    return Number.isInteger(tmdbId) ? buildTmdbMediaKey(type === 'Movie' ? 'movie' : 'tv', tmdbId) : null
  }
  return airMetaKey(type === 'MusicAlbum' ? 'album' : 'book', id.externalId)
}

export function catalogKeyOf(mediaKey: string): CatalogKey | null {
  const tmdb = parseTmdbMediaKey(mediaKey)
  if (tmdb) return tmdb.kind === 'movie' ? movieKey(tmdb.tmdbId) : seriesKey(tmdb.tmdbId)
  const key = parseAirMetaKey(mediaKey)
  if (key?.kind === 'album') return albumKey(key.id)
  if (key?.kind === 'song') return songItemKey(key.id)
  if (key?.kind === 'artist') return artistKey(key.id)
  if (key?.kind === 'author') return authorKey(key.id)
  return bookKey(mediaKey, 'ebook')
}

export function sourceSongKeyOf(mediaKey: string): CatalogKey | null {
  const source = parseMediaKey(mediaKey)
  return source?.resourceType === 'track' && platformOfProvider(`${source.provider}-track`)
    ? platformSongKey(source.provider, source.id)
    : null
}

export function mediaKeyOfIds(type: CatalogItemType, ids: readonly ExternalId[]): string | null {
  const id = (provider: string) => ids.find((candidate) => candidate.provider === provider)?.externalId
  switch (type) {
    case 'Movie':
      return keyed(id(PROVIDERS.tmdbMovie), (value) => buildTmdbMediaKey('movie', Number(value)))
    case 'Series':
      return keyed(id(PROVIDERS.tmdbTv), (value) => buildTmdbMediaKey('tv', Number(value)))
    case 'MusicArtist':
      return keyed(id(PROVIDERS.airmetaArtist), (value) => airMetaKey('artist', value))
    case 'MusicAlbum':
      return keyed(id(PROVIDERS.airmetaAlbum), (value) => airMetaKey('album', value))
    case 'Audio': {
      const song = id(PROVIDERS.airmetaSong) ?? id(PROVIDERS.airmetaStandaloneSong)
      if (song) return airMetaKey('song', song)
      for (const { provider, externalId } of ids) {
        const platform = platformOfProvider(provider)
        if (platform && provider.endsWith('-track'))
          return buildMediaKey({ provider: platform, resourceType: 'track', id: externalId })
      }
      return null
    }
    case 'Person':
      return keyed(id(PROVIDERS.airmetaAuthor), (value) => airMetaKey('author', value))
    case 'Book':
    case 'AudioBook':
      for (const candidate of ids) {
        const book = bookOfExternalId(candidate)
        if (book) return book.mediaKey
      }
      for (const candidate of ids) {
        const book = legacyBookOfExternalId(candidate)
        if (book) return book.mediaKey
      }
      return null
    default:
      return null
  }
}

function keyed(value: string | undefined, build: (value: string) => string): string | null {
  return value === undefined ? null : build(value)
}
