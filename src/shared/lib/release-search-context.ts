import type { FulfilmentTarget } from '@shared/fulfilment-rules'
import type { DownloadSearchTarget, DownloadWorkLabel } from '@shared/types/acquisition'
import type { BookDetails, MediaDetails, MusicAlbumDetails, MusicRecordingDetails } from '@shared/types/metadata'
import type { ReleaseSearchWork } from '@/shared/lib/release-search'
import type { ReleaseSearchMedia } from '@/shared/ui/release-search-dialog'

/** [spec: requests/manual-search-same-plan] */
export interface ReleaseSearchContext {
  media: ReleaseSearchMedia
  displayQuery: string
  search: ReleaseSearchWork
  fulfilmentTarget: FulfilmentTarget
  work: DownloadWorkLabel
  shares: boolean
  fingerprint: string
}

export function getMediaReleaseSearchContext(media: MediaDetails, seasonNumber?: number): ReleaseSearchContext {
  const season = media.kind === 'tv' ? seasonNumber : undefined
  return context({
    media,
    displayQuery: media.originalTitle || media.title,
    search: { mediaKey: `tmdb:${media.kind}:${media.id}`, ...(season === undefined ? {} : { season }) },
    fulfilmentTarget: {
      kind: media.kind === 'tv' ? 'tv' : 'movie',
      seasonNumber: season ?? null,
      episodeCount:
        season === undefined
          ? null
          : (media.seasons.find((item) => item.seasonNumber === season)?.episodeCount ?? null),
    },
    work: { title: media.title, creators: [], imageUrl: media.posterUrl },
    // [spec: requests/manual-ingest-methods] [spec: requests/manual-search-shares]
    shares: media.kind === 'movie' || season !== undefined,
  })
}

export function getBookReleaseSearchContext(
  book: BookDetails,
  target: Extract<DownloadSearchTarget, 'ebook' | 'audiobook'>,
  mediaKey = book.mediaKey,
): ReleaseSearchContext {
  return context({
    media: {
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
    },
    displayQuery: book.title,
    search: { mediaKey, target },
    fulfilmentTarget: { kind: 'book', bookFormat: target },
    work: { title: book.title, creators: book.authors, imageUrl: book.coverUrl },
    shares: false,
  })
}

export function getMusicReleaseSearchContext(
  album: MusicAlbumDetails,
  mediaKey = album.mediaKey,
): ReleaseSearchContext {
  const posterUrl = album.coverArt.frontThumbnailUrl ?? album.coverArt.frontUrl
  return context({
    media: {
      id: 0,
      kind: 'movie',
      title: album.title,
      originalTitle: album.title,
      overview: album.artist ?? '',
      posterUrl,
      backdropUrl: null,
      releaseYear: album.releaseYear,
      rating: null,
      genres: [],
      downloadCategory: 'media:music',
    },
    displayQuery: album.title,
    search: { mediaKey, target: 'music' },
    fulfilmentTarget: { kind: 'music', musicUnit: 'album' },
    work: { title: album.title, creators: album.artists.map((artist) => artist.name), imageUrl: posterUrl },
    shares: false,
  })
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
  return context({
    media: {
      id: 0,
      kind: 'movie',
      title: song.title,
      originalTitle: song.title,
      overview: song.artists.join(', '),
      posterUrl: song.coverUrl,
      backdropUrl: null,
      releaseYear: null,
      rating: null,
      genres: [],
      downloadCategory: 'media:music',
    },
    displayQuery: song.title,
    search: { mediaKey: song.mediaKey, target: 'music' },
    fulfilmentTarget: { kind: 'music', musicUnit: 'song' },
    work: { title: song.title, creators: song.artists, imageUrl: song.coverUrl },
    shares: false,
  })
}

function context(fields: Omit<ReleaseSearchContext, 'fingerprint'>): ReleaseSearchContext {
  return { ...fields, fingerprint: JSON.stringify(fields.search) }
}
