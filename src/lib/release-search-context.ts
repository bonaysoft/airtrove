import type { FulfilmentTarget } from '@shared/fulfilment-rules'
import type { ReleaseMatchCriteria, ResourceDownloadSearchInput } from '@shared/indexer-search'
import { uniqueStrings } from '@shared/indexer-search'
import { seasonSearchToken } from '@shared/release-season'
import type { DownloadSearchTarget, DownloadWorkLabel } from '@shared/types/acquisition'
import type { BookDetails, MediaDetails, MusicAlbumDetails, MusicRecordingDetails } from '@shared/types/metadata'
import type { ReleaseSearchMedia } from '@/components/release-search-dialog'

export type ReleaseSearchContext =
  | {
      mode: 'media'
      media: ReleaseSearchMedia
      displayQuery: string
      search: ReleaseMatchCriteria
      fulfilmentTarget: FulfilmentTarget
      fingerprint: string
    }
  | {
      mode: 'resource'
      media: ReleaseSearchMedia
      displayQuery: string
      search: ResourceDownloadSearchInput
      fulfilmentTarget: FulfilmentTarget
      fingerprint: string
    }

export interface MediaReleaseSearchInput extends ReleaseMatchCriteria {
  label: string
}

export interface ResourceReleaseSearchInput extends ResourceDownloadSearchInput {
  item: ReleaseSearchMedia
  title: string
  aliases: string[]
  creators: string[]
  year: string | null
  formats: string[]
  narrator: string | null
}

export function getMediaReleaseSearchInput(media: MediaDetails, seasonNumber?: number): MediaReleaseSearchInput {
  const title = media.originalTitle || media.title
  const aliases = uniqueStrings(media.aliases)
  const season = media.kind === 'tv' && seasonNumber !== undefined ? seasonNumber : undefined
  const query = [title, season === undefined ? media.releaseYear : seasonSearchToken(season)].filter(Boolean).join(' ')
  const tmdbId = Number(media.ids.tmdb)
  const tvdbId = Number(media.ids.tvdb)
  const imdbId = normalizeImdbId(media.ids.imdb)
  const hasTmdbId = Number.isFinite(tmdbId) && tmdbId > 0
  const hasTvdbId = Number.isFinite(tvdbId) && tvdbId > 0

  return {
    query,
    title,
    originalTitle: media.originalTitle,
    localizedTitle: media.title,
    englishTitle: media.englishTitle,
    originalLanguage: media.language,
    aliases,
    year: media.releaseYear,
    kind: media.kind,
    tmdbId: hasTmdbId ? tmdbId : undefined,
    tvdbId: hasTvdbId ? tvdbId : undefined,
    imdbId,
    ...(season === undefined ? {} : { seasonNumber: season }),
    label: query,
  }
}

export function getMediaReleaseSearchContext(media: MediaDetails, seasonNumber?: number): ReleaseSearchContext {
  const search = getMediaReleaseSearchInput(media, seasonNumber)
  const context = {
    mode: 'media' as const,
    media,
    displayQuery: search.label,
    search,
    fulfilmentTarget: mediaFulfilmentTarget(media, search),
  }

  return {
    ...context,
    fingerprint: getSearchFingerprint(context),
  }
}

export function getBookReleaseSearchInput(
  book: BookDetails,
  target: Extract<DownloadSearchTarget, 'ebook' | 'audiobook'>,
  mediaKey = book.mediaKey,
): ResourceReleaseSearchInput {
  const targetFormat = target === 'ebook' ? 'ebook' : 'audiobook'
  const formats = target === 'ebook' ? ['ebook', 'epub', 'mobi', 'azw3', 'pdf'] : ['audiobook', 'm4b', 'm4a', 'mp3']
  const year = book.firstPublishYear ? String(book.firstPublishYear) : null
  const query = [book.title, book.authors[0], year, targetFormat].filter(Boolean).join(' ')

  return {
    target,
    mediaKey,
    query,
    item: toBookReleaseMedia(book, target),
    title: book.title,
    aliases: uniqueStrings(book.aliases),
    creators: uniqueStrings(book.authors),
    year,
    formats,
    narrator: null,
  }
}

export function getBookReleaseSearchContext(
  book: BookDetails,
  target: Extract<DownloadSearchTarget, 'ebook' | 'audiobook'>,
  mediaKey = book.mediaKey,
): ReleaseSearchContext {
  const input = getBookReleaseSearchInput(book, target, mediaKey)
  const context = {
    mode: 'resource' as const,
    media: input.item,
    displayQuery: input.query,
    search: input,
    fulfilmentTarget: { kind: 'book', bookFormat: target } satisfies FulfilmentTarget,
  }

  return {
    ...context,
    fingerprint: getSearchFingerprint(context),
  }
}

export function getMusicReleaseSearchInput(
  album: MusicAlbumDetails,
  mediaKey = album.mediaKey,
): ResourceReleaseSearchInput {
  const artists = uniqueStrings([album.artist ?? '', ...album.artists.map((artist) => artist.name)].filter(Boolean))
  const query = [artists[0], album.title].filter(Boolean).join(' ')

  return {
    target: 'music',
    mediaKey,
    query,
    item: toMusicReleaseMedia(album),
    title: album.title,
    aliases: uniqueStrings(album.aliases.map((alias) => alias.name)),
    creators: artists,
    year: album.releaseYear,
    formats: ['flac', 'mp3', 'lossless'],
    narrator: null,
  }
}

export function getMusicReleaseSearchContext(
  album: MusicAlbumDetails,
  mediaKey = album.mediaKey,
): ReleaseSearchContext {
  const input = getMusicReleaseSearchInput(album, mediaKey)
  const context = {
    mode: 'resource' as const,
    media: input.item,
    displayQuery: input.query,
    search: input,
    fulfilmentTarget: { kind: 'music', musicUnit: 'album' } satisfies FulfilmentTarget,
  }

  return {
    ...context,
    fingerprint: getSearchFingerprint(context),
  }
}

export interface SongReleaseSearchSubject {
  mediaKey: string
  title: string
  artists: string[]
  coverUrl: string | null
}

export function songReleaseSubject(recording: MusicRecordingDetails): SongReleaseSearchSubject {
  const cover = recording.album?.coverArt
  return {
    mediaKey: recording.mediaKey,
    title: recording.title,
    artists: recording.artists.map((artist) => artist.name),
    coverUrl: cover ? (cover.frontThumbnailUrl ?? cover.frontUrl) : null,
  }
}

export function getSongReleaseSearchContext(song: SongReleaseSearchSubject): ReleaseSearchContext {
  const artists = uniqueStrings(song.artists.filter(Boolean))
  const query = [artists[0], song.title].filter(Boolean).join(' ')
  const item: ReleaseSearchMedia = {
    id: 0,
    kind: 'movie',
    title: song.title,
    originalTitle: song.title,
    overview: artists.join(', '),
    posterUrl: song.coverUrl,
    backdropUrl: null,
    releaseYear: null,
    rating: null,
    genres: [],
    downloadCategory: 'media:music',
  }
  const input: ResourceReleaseSearchInput = {
    target: 'music',
    ...(song.mediaKey ? { mediaKey: song.mediaKey } : {}),
    query,
    item,
    title: song.title,
    aliases: [],
    creators: artists,
    year: null,
    formats: ['flac', 'mp3', 'lossless'],
    narrator: null,
  }
  const context = {
    mode: 'resource' as const,
    media: item,
    displayQuery: query,
    search: input,
    fulfilmentTarget: { kind: 'music', musicUnit: 'song' } satisfies FulfilmentTarget,
  }
  return { ...context, fingerprint: getSearchFingerprint(context) }
}

function mediaFulfilmentTarget(media: MediaDetails, search: MediaReleaseSearchInput): FulfilmentTarget {
  const kind: 'movie' | 'tv' = search.kind === 'tv' ? 'tv' : 'movie'
  const seasonNumber = search.seasonNumber ?? null
  const episodeCount =
    seasonNumber === null
      ? null
      : (media.seasons.find((item) => item.seasonNumber === seasonNumber)?.episodeCount ?? null)
  const titles = uniqueStrings(
    [search.title, search.originalTitle, search.localizedTitle, search.englishTitle, ...(search.aliases ?? [])].filter(
      (title): title is string => Boolean(title),
    ),
  )

  return {
    kind,
    seasonNumber,
    episodeCount,
    subject: {
      titles,
      year: search.year ?? null,
      imdbId: search.imdbId ?? null,
      tmdbId: search.tmdbId ?? null,
    },
  }
}

function getSearchFingerprint(context: Omit<ReleaseSearchContext, 'fingerprint'>) {
  return JSON.stringify({
    mode: context.mode,
    search: context.search,
    media: {
      id: context.media.id,
      kind: context.media.kind,
      title: context.media.title,
      year: context.media.releaseYear,
      category: context.media.downloadCategory,
    },
  })
}

function toBookReleaseMedia(book: BookDetails, target: 'ebook' | 'audiobook'): ReleaseSearchMedia {
  return {
    id: 0,
    kind: 'movie',
    title: book.title,
    originalTitle: book.title,
    overview: book.description ?? '',
    posterUrl: book.coverUrl,
    backdropUrl: null,
    releaseYear: book.firstPublishYear ? String(book.firstPublishYear) : null,
    rating: null,
    genres: book.languages,
    downloadCategory: `media:${target}`,
  }
}

function toMusicReleaseMedia(album: MusicAlbumDetails): ReleaseSearchMedia {
  return {
    id: 0,
    kind: 'movie',
    title: album.title,
    originalTitle: album.title,
    overview: album.artist ?? '',
    posterUrl: album.coverArt.frontThumbnailUrl ?? album.coverArt.frontUrl,
    backdropUrl: null,
    releaseYear: album.releaseYear,
    rating: null,
    genres: [],
    downloadCategory: 'media:music',
  }
}

function normalizeImdbId(value: string | null): string | undefined {
  if (!value) return undefined
  return /^tt\d+$/i.test(value) ? value.toLowerCase() : undefined
}

export function downloadWorkLabel(context: ReleaseSearchContext): DownloadWorkLabel {
  const { media } = context
  return context.mode === 'resource'
    ? { title: context.search.title || media.title, creators: context.search.creators ?? [], imageUrl: media.posterUrl }
    : { title: media.title, creators: [], imageUrl: media.posterUrl }
}
