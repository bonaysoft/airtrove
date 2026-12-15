import type { LibraryKind } from './common'
import type { LibraryBook } from './library'
import type { BookDetails, MediaSearchItem } from './metadata'
import type { MusicTrackRequest } from './requests'

export interface BookProgressInput {
  fileId: string
  location: string
  fraction: number
  chapter?: string | null
}

export const PLAYLIST_KINDS = ['all', 'video', 'music'] as const
export type PlaylistKind = (typeof PLAYLIST_KINDS)[number]
export const PLAYLIST_ORDERS = ['updatedAt desc', 'name asc'] as const
export type PlaylistOrder = (typeof PLAYLIST_ORDERS)[number]

export const BOOK_ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const
export type BookAnnotationColor = (typeof BOOK_ANNOTATION_COLORS)[number]

export interface BookAnnotation {
  id: string
  fileId: string
  location: string
  quote: string
  color: BookAnnotationColor
  note: string | null
  chapter: string | null
  createdAt: string
  updatedAt: string
}

export interface BookAnnotationInput {
  location: string
  quote: string
  color: BookAnnotationColor
  note?: string | null
  chapter?: string | null
}

export interface BookAnnotationPatch {
  color?: BookAnnotationColor
  note?: string | null
}

export interface LibraryMarks {
  mediaKey: string
  libraryItemId: string
  savedAt: string | null
  watchedAt: string | null
  updatedAt: string
  held: boolean
}

export interface LibraryWorkCard {
  kind: 'music' | 'book'
  title: string
  creators: string[]
  coverUrl: string | null
  releaseYear: string | null
}

export type LibraryMediaItem = (MediaSearchItem & LibraryMarks) | (LibraryWorkCard & LibraryMarks)

export type LibraryFilterKind = LibraryKind | 'all'
export type LibraryFilterStatus = 'all' | 'saved' | 'unwatched' | 'watched'
export const LIBRARY_MARK_ORDERS = ['savedAt desc', 'savedAt asc', 'watchedAt desc', 'watchedAt asc'] as const

export type ReadingCard = { kind: 'book' } & Pick<
  BookDetails,
  'title' | 'coverUrl' | 'authors' | 'authorRefs' | 'authorIds' | 'firstPublishYear'
>

export interface LibraryStateItem {
  mediaKey: string
  id: number | null
  kind: LibraryKind
  savedAt: string | null
  watchedAt: string | null
  updatedAt: string
  readingCard?: ReadingCard
  heldBook?: LibraryBook
}

export interface LibraryPageInput {
  page: number
  pageSize: number
  language?: string
  kind?: LibraryFilterKind
  status?: LibraryFilterStatus
  onlyInLibrary?: boolean
  orderBy?: (typeof LIBRARY_MARK_ORDERS)[number]
}

export interface LibraryMediaPage {
  items: LibraryMediaItem[]
  page: number
  pageSize: number
  totalResults: number
  totalPages: number
}

export type MusicReleaseKind =
  | 'album'
  | 'single'
  | 'ep'
  | 'compilation'
  | 'soundtrack'
  | 'live'
  | 'broadcast'
  | 'other'
  | 'unknown'
export const MUSIC_DOWNLOAD_STATUSES = ['available', 'unavailable', 'unknown'] as const
export type MusicDownloadStatus = (typeof MUSIC_DOWNLOAD_STATUSES)[number]
export const MUSIC_AVAILABILITY_REASONS = [
  'membership_required',
  'purchase_required',
  'trial_only',
  'region_restricted',
  'removed_or_unlicensed',
  'authentication_required',
  'risk_control',
  'rate_limited',
  'provider_unavailable',
  'provider_error',
  'malformed_response',
] as const
export type MusicAvailabilityReason = (typeof MUSIC_AVAILABILITY_REASONS)[number]

export interface MusicCollectionSummary {
  id: string
  kind: 'playlist'
  provider: string
  externalId: string
  title: string
  description: string | null
  coverUrl: string | null
  ownerName: string | null
  trackCount: number
  libraryAddedAt: string | null
  remoteUpdatedAt: string | null
  lastSyncedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MusicLibraryRelease {
  id: string
  provider: string
  externalId: string
  title: string
  artists: string[]
  releaseDate: string | null
  releaseType: MusicReleaseKind
  providerReleaseType: string | null
  coverUrl: string | null
  discNumber: number | null
  trackNumber: number | null
}

export type MusicBrainzMatchStatus = 'matched' | 'not_found' | 'pending'

export interface MusicBrainzMatch {
  status: MusicBrainzMatchStatus
  recordingKey: string | null
  albumKey: string | null
}

export interface MusicLibraryTrack {
  id: string
  provider: string
  externalId: string
  mediaKey: string
  title: string
  artists: string[]
  release: MusicLibraryRelease | null
  coverUrl: string | null
  durationMs: number | null
  isrcs: string[]
  musicbrainz: MusicBrainzMatch
  downloadStatus: MusicDownloadStatus
  downloadReason: MusicAvailabilityReason | null
  downloadProviderCode: string | null
  downloadCheckedAt: string | null
  position: number
  addedAt: string | null
  held: boolean
  request: MusicTrackRequest | null
}

export type MusicFavoriteTrackInput = Omit<
  MusicLibraryTrack,
  | 'id'
  | 'position'
  | 'addedAt'
  | 'downloadStatus'
  | 'downloadReason'
  | 'downloadProviderCode'
  | 'downloadCheckedAt'
  | 'request'
  | 'musicbrainz'
  | 'held'
>

export interface ContinueWatchingItem {
  kind: 'movie' | 'episode'
  tmdbId: number
  seasonNumber: number | null
  episodeNumber: number | null
  title: string
  episodeTitle: string | null
  logoUrl?: string | null
  backdropUrl: string | null
  stillUrl: string | null
  positionSeconds: number
  durationSeconds: number | null
  lastPlayedAt: string
}

export interface ContinueWatching {
  items: ContinueWatchingItem[]
}

export interface PlaybackSegment {
  start: number
  end: number
}

export interface PlaybackState {
  positionSeconds: number
  durationSeconds: number | null
  played: boolean
  tracked: boolean
  intro: PlaybackSegment | null
  credits: PlaybackSegment | null
}

export interface EpisodePlayback {
  seasonNumber: number
  episodeNumber: number
  positionSeconds: number
  durationSeconds: number | null
  played: boolean
}

export interface SeriesPlayback {
  episodes: EpisodePlayback[]
  upNext: { seasonNumber: number; episodeNumber: number } | null
}

export interface PlaybackReport {
  positionSeconds: number
  durationSeconds: number | null
  stopped: boolean
}

export type CollectionSource = 'tmdb' | 'smart' | 'manual'

export interface CollectionSummary {
  id: string
  name: string
  source: CollectionSource
  tmdbCollectionId: number | null
  itemCount: number
  posterUrl: string | null
  posters: string[]
}

export interface Collections {
  items: CollectionSummary[]
}

export type CollectionPartState = 'library' | 'missing' | 'unreleased'

export interface CollectionPart {
  media: MediaSearchItem
  releaseDate: string | null
  state: CollectionPartState
}

export interface CollectionDetails {
  id: string | null
  name: string
  source: CollectionSource
  tmdbCollectionId: number | null
  overview: string | null
  posterUrl: string | null
  backdropUrl: string | null
  parts: CollectionPart[]
}

export const PLAYLIST_MEDIA = ['video', 'music'] as const
export type PlaylistMedia = (typeof PLAYLIST_MEDIA)[number]

export type PlaylistEntryKind = 'movie' | 'episode' | 'track' | 'other'

export interface PlaylistVideoEntry {
  entryId: string
  kind: 'movie' | 'episode'
  tmdbId: number
  seasonNumber: number | null
  episodeNumber: number | null
  title: string
  episodeTitle: string | null
  releaseYear: string | null
  overview: string | null
  rating: number | null
  posterUrl: string | null
  backdropUrl: string | null
  durationSeconds: number | null
}

export interface PlaylistTrackAlbum {
  mediaKey: string | null
  title: string
}

export interface PlaylistTrackEntry {
  entryId: string
  kind: 'track'
  mediaKey: string
  title: string
  artists: string[]
  album: PlaylistTrackAlbum | null
  coverUrl: string | null
  durationSeconds: number | null
  held: boolean
  musicbrainz: MusicBrainzMatchStatus
}

export interface FavoriteSong extends Omit<PlaylistTrackEntry, 'entryId' | 'kind'> {
  favoritedAt: string
}

export interface PlaylistOtherEntry {
  entryId: string
  kind: 'other'
  title: string
}

export type PlaylistEntry = PlaylistVideoEntry | PlaylistTrackEntry | PlaylistOtherEntry

export interface PlaylistSummary {
  id: string
  name: string
  media: PlaylistMedia
  videoCount: number
  audioCount: number
  covers: string[]
  createdAt: string
  updatedAt: string
}

export interface Playlists {
  items: PlaylistSummary[]
}

export interface PlaylistDetails extends PlaylistSummary {
  entries: PlaylistEntry[]
  durationSeconds: number | null
}

export type PlaylistTitle =
  | { kind: 'movie'; tmdbId: number }
  | { kind: 'tv'; tmdbId: number }
  | { kind: 'episode'; tmdbId: number; seasonNumber: number; episodeNumber: number }
