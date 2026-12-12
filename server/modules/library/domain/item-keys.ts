import { bookAddress, bookKeyFromAddress } from '@shared/book-address'
import {
  buildMediaKey,
  buildMusicBrainzArtistKey,
  buildMusicBrainzMediaKey,
  buildTmdbMediaKey,
  parseMediaKey,
  parseMusicBrainzArtistKey,
  parseMusicBrainzMediaKey,
  parseTmdbMediaKey,
} from '@shared/media-key'
import type { BookFormat } from '@shared/types/library'

export const PROVIDERS = {
  tmdbMovie: 'tmdb-movie',
  tmdbTv: 'tmdb-tv',
  imdb: 'imdb',
  musicbrainzArtist: 'musicbrainz-artist',
  musicbrainzReleaseGroup: 'musicbrainz-release-group',
  musicbrainzRelease: 'musicbrainz-release',
  standaloneRecording: 'airtrove-standalone-recording',
  musicbrainzRecording: 'musicbrainz-recording',
  musicbrainzAlbumTrack: 'musicbrainz-release-group-track',
  openLibraryWork: 'openlibrary-work',
  isbn: 'isbn',
  doubanBook: 'douban-book',
  openLibraryAuthor: 'openlibrary-author',
  doubanAuthor: 'douban-author',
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

export function artistKey(mbid: string): CatalogKey {
  return { type: 'MusicArtist', provider: PROVIDERS.musicbrainzArtist, externalId: mbid }
}

export function authorKey(source: 'openlibrary' | 'douban', id: string): CatalogKey {
  return {
    type: 'Person',
    provider: source === 'openlibrary' ? PROVIDERS.openLibraryAuthor : PROVIDERS.doubanAuthor,
    externalId: id,
  }
}

export function albumKey(releaseGroupMbid: string): CatalogKey {
  return { type: 'MusicAlbum', provider: PROVIDERS.musicbrainzReleaseGroup, externalId: releaseGroupMbid }
}

export function albumTrackKey(releaseGroupMbid: string, discNumber: number, position: number | string): CatalogKey {
  return {
    type: 'Audio',
    provider: PROVIDERS.musicbrainzAlbumTrack,
    externalId: `${releaseGroupMbid}/${discNumber}/${position}`,
  }
}

const BOOK_PROVIDERS: Record<string, string> = {
  openlibrary: PROVIDERS.openLibraryWork,
  isbn: PROVIDERS.isbn,
  doubanbook: PROVIDERS.doubanBook,
}

export function bookKey(mediaKey: string, format: BookFormat): CatalogKey | null {
  const address = bookAddress(mediaKey)
  const parts = parseMediaKey(mediaKey)
  const provider = parts ? BOOK_PROVIDERS[parts.provider] : undefined
  if (!address || !parts || !provider || bookKeyFromAddress(address) !== mediaKey) return null
  return format === 'audiobook'
    ? { type: 'AudioBook', provider: `${provider}${AUDIOBOOK}`, externalId: parts.id }
    : { type: 'Book', provider, externalId: parts.id }
}

export function bookOfExternalId(id: ExternalId): { mediaKey: string; format: BookFormat } | null {
  const format: BookFormat = id.provider.endsWith(AUDIOBOOK) ? 'audiobook' : 'ebook'
  const provider = format === 'audiobook' ? id.provider.slice(0, -AUDIOBOOK.length) : id.provider
  const source = Object.entries(BOOK_PROVIDERS).find(([, value]) => value === provider)?.[0]
  if (!source) return null
  return {
    mediaKey: buildMediaKey({
      provider: source,
      resourceType: source === 'openlibrary' ? 'work' : 'book',
      id: id.externalId,
    }),
    format,
  }
}

export const BOOK_ITEM_PROVIDERS: readonly string[] = Object.values(BOOK_PROVIDERS).flatMap((provider) => [
  provider,
  `${provider}${AUDIOBOOK}`,
])

export function songKey(platform: string, externalId: string): CatalogKey {
  return { type: 'Audio', provider: `${platform}-track`, externalId }
}

export function songAlbumKey(platform: string, externalId: string): CatalogKey {
  return { type: 'MusicAlbum', provider: `${platform}-album`, externalId }
}

export function platformOfProvider(provider: string): string | null {
  const match = /^(.+)-(track|album)$/.exec(provider)
  return match?.[1] && !match[1].startsWith('musicbrainz') ? match[1] : null
}

export const MARKED_WORK_TYPES = ['Movie', 'Series', 'MusicAlbum', 'Book'] as const
export type MarkedWorkType = (typeof MARKED_WORK_TYPES)[number]

export const WORK_KEY_PROVIDERS: Record<MarkedWorkType, readonly string[]> = {
  Movie: [PROVIDERS.tmdbMovie],
  Series: [PROVIDERS.tmdbTv],
  MusicAlbum: [PROVIDERS.musicbrainzReleaseGroup],
  Book: Object.values(BOOK_PROVIDERS),
}

export function workMediaKey(type: MarkedWorkType, id: ExternalId): string | null {
  if (!WORK_KEY_PROVIDERS[type].includes(id.provider)) return null
  if (type === 'Movie' || type === 'Series') {
    const tmdbId = Number(id.externalId)
    return Number.isInteger(tmdbId) ? buildTmdbMediaKey(type === 'Movie' ? 'movie' : 'tv', tmdbId) : null
  }
  if (type === 'MusicAlbum') return buildMusicBrainzMediaKey('release-group', id.externalId)
  return bookOfExternalId(id)?.mediaKey ?? null
}

export function catalogKeyOf(mediaKey: string): CatalogKey | null {
  const tmdb = parseTmdbMediaKey(mediaKey)
  if (tmdb) return tmdb.kind === 'movie' ? movieKey(tmdb.tmdbId) : seriesKey(tmdb.tmdbId)
  const music = parseMusicBrainzMediaKey(mediaKey)
  if (music?.resourceType === 'release-group') return albumKey(music.mbid)
  if (music?.resourceType === 'release')
    return { type: 'MusicAlbum', provider: PROVIDERS.musicbrainzRelease, externalId: music.mbid }
  if (music?.resourceType === 'recording')
    return { type: 'Audio', provider: PROVIDERS.musicbrainzRecording, externalId: music.mbid }
  const artist = parseMusicBrainzArtistKey(mediaKey)
  if (artist) return artistKey(artist)
  return bookKey(mediaKey, 'ebook')
}

export function mediaKeyOfIds(type: CatalogItemType, ids: readonly ExternalId[]): string | null {
  const id = (provider: string) => ids.find((candidate) => candidate.provider === provider)?.externalId
  switch (type) {
    case 'Movie':
      return keyed(id(PROVIDERS.tmdbMovie), (value) => buildTmdbMediaKey('movie', Number(value)))
    case 'Series':
      return keyed(id(PROVIDERS.tmdbTv), (value) => buildTmdbMediaKey('tv', Number(value)))
    case 'MusicArtist':
      return keyed(id(PROVIDERS.musicbrainzArtist), buildMusicBrainzArtistKey)
    case 'MusicAlbum':
      return keyed(id(PROVIDERS.musicbrainzReleaseGroup), (value) => buildMusicBrainzMediaKey('release-group', value))
    case 'Audio':
      return keyed(id(PROVIDERS.musicbrainzRecording) ?? id(PROVIDERS.standaloneRecording), (value) =>
        buildMusicBrainzMediaKey('recording', value),
      )
    case 'Book':
    case 'AudioBook':
      for (const candidate of ids) {
        const book = bookOfExternalId(candidate)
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
