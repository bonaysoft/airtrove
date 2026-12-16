import type { AvailabilityState, DownloadTaskStatus } from './acquisition'
import type { LibraryAlbum, LibraryBook, LibraryTrack, MediaFileQuality } from './library'
import type {
  BookSearchItem,
  MediaCollection,
  MediaExternalRating,
  MediaSearchItem,
  MusicAlbumSearchItem,
  MusicAlias,
  MusicArtistCredit,
  MusicArtistDetails,
  MusicChartItem,
  MusicCoverArt,
  MusicDiscoveryRange,
  MusicExternalId,
  MusicIdSource,
  MusicIdType,
  MusicMedium,
  MusicReleaseType,
} from './metadata'
import type { MusicTrackRequest, RequestStatus, RequestSummary, WeeklyQuotas } from './requests'
import type {
  MusicAvailabilityReason,
  MusicDownloadStatus,
  PlaylistDetails,
  PlaylistEntry,
  PlaylistTrackEntry,
} from './shelf'
import type { Subscription } from './subscriptions'

export const BOOK_DISCOVER_SUBJECTS = [
  'fiction',
  'science_fiction',
  'fantasy',
  'mystery_and_detective_stories',
  'history',
] as const

export interface BookDiscover {
  shelves: Record<string, BookSearchItem[]>
  library: LibraryBook[]
}

export type BookDiscoveryMode = 'trending' | 'subject' | 'author'
export type BookTrendingPeriod = 'daily' | 'weekly' | 'monthly' | 'yearly'

export interface BookDiscoveryInput {
  mode: BookDiscoveryMode
  period: BookTrendingPeriod
  subject?: string
  author?: string
  page: number
  pageSize: number
}

export interface MusicTrackSearchItem {
  mediaKey: string
  resourceType: 'song'
  releaseMediaKey: string
  title: string
  artist: string | null
  artists: MusicArtistCredit[]
  albumTitle: string | null
  coverArt: MusicCoverArt
  durationMs: number | null
  isrcs: string[]
  scoreLabel: string | null
}

export type MusicSearchItem = MusicAlbumSearchItem | MusicTrackSearchItem

export type MusicDiscoveryMode = 'popular' | 'genre'
export type MusicChartType = 'albums' | 'tracks'
export type MusicGenre = 'rock' | 'jazz' | 'electronic' | 'hip-hop' | 'classical' | 'pop' | 'metal'

export interface MusicDiscoveryInput {
  mode: MusicDiscoveryMode
  range: MusicDiscoveryRange
  chartType: MusicChartType
  genre?: MusicGenre
  releaseType: MusicReleaseType
  year?: string
  page: number
  pageSize: number
}

export interface MusicSourceItem {
  source: MusicIdSource
  type: MusicIdType
  id: string
  airmeta: { song: string | null; album: string | null; artist: string | null } | null
  title: string | null
  artist: string | null
  sourceUrl: string
}

export interface CatalogAlbumEdition extends MusicAlbumSearchItem {
  relatedAlbums?: MusicArtistDetails['albums']
  resourceType: 'edition'
  idAliases: string[]
  externalIds: MusicExternalId[]
  albumMediaKey: string
  aliases: MusicAlias[]
  formats: string[]
  barcode: string | null
  status: string | null
  discs: MusicMedium[]
  links: Record<string, string>
}

export interface CatalogAlbum extends MusicAlbumSearchItem {
  degraded?: boolean
  relatedAlbums?: MusicArtistDetails['albums']
  resourceType: 'album'
  idAliases: string[]
  externalIds: MusicExternalId[]
  aliases: MusicAlias[]
  preferredEdition: CatalogAlbumEdition | null
  links: Record<string, string>
}

export interface PlaylistPageTrack extends PlaylistTrackEntry {
  request: MusicTrackRequest | null
  availability: { status: MusicDownloadStatus; reason: MusicAvailabilityReason | null }
}

export type PlaylistPageEntry = Exclude<PlaylistEntry, PlaylistTrackEntry> | PlaylistPageTrack

export interface PlaylistSource {
  provider: string
  ownerName: string | null
  lastSyncedAt: string | null
}

export interface PlaylistPage extends Omit<PlaylistDetails, 'entries'> {
  entries: PlaylistPageEntry[]
  source: PlaylistSource | null
}

export interface MediaExtras {
  collection: MediaCollection | null
  directorFilms: MediaSearchItem[]
  externalRatings: MediaExternalRating[]
  logoUrl?: string
  title?: string
}

export const CALENDAR_MAX_RANGE_DAYS = 62

export interface MediaFileTech {
  container: string | null
  videoCodec: string | null
  audioCodec: string | null
  audioChannels: string | null
  hdr: string | null
  bitDepth: number | null
}

export interface PlayableFile {
  id: string
  fileName: string
  sizeBytes: number
  quality: MediaFileQuality
  tech: MediaFileTech
  seasonNumber: number | null
  episodeNumber: number | null
  links: { stream: string }
}

export interface MediaLocation {
  fileId: string
  storageId: string
  storageName: string
  links: { stream: string }
}

export interface MediaVersion {
  id: string
  fileName: string
  sizeBytes: number
  quality: MediaFileQuality
  tech: MediaFileTech
  seasonNumber: number | null
  episodeNumber: number | null
  locations: MediaLocation[]
  links: { stream: string }
}

export interface AvailabilityDownload {
  id: string
  status: DownloadTaskStatus
  stage: 'downloading' | 'uploading' | null
  downloadedBytes: number
  totalBytes: number | null
  progress: number | null
  playable: boolean
  links: { files: string } | null
}

export interface AvailabilityRequest {
  id: string
  status: RequestStatus
  seasonNumber: number | null
  rejectionReason: string | null
}

export interface TitleAvailability {
  mediaKey: string
  kind: 'movie' | 'tv'
  state: AvailabilityState
  versions: MediaVersion[]
  seasons: Array<{ seasonNumber: number; episodeCount: number }>
  downloads: AvailabilityDownload[]
  requests: AvailabilityRequest[]
}

export interface EpisodeDownload {
  downloadId: string
  fileIdx: number | null
  playable: boolean
  links: { stream: string } | null
}

export interface EpisodeAvailability {
  episodeNumber: number
  state: AvailabilityState
  versions: MediaVersion[]
  download: EpisodeDownload | null
}

export interface SeasonAvailability {
  mediaKey: string
  seasonNumber: number
  state: AvailabilityState
  episodes: EpisodeAvailability[]
  otherEpisodes: AvailabilityState
  unplacedFiles: PlayableFile[]
  downloads: AvailabilityDownload[]
  request: AvailabilityRequest | null
}

export interface StremioAddonInstall {
  manifestUrl: string
  installUrl: string
}

export interface SignInBackdrop {
  title: string
  backdropUrl: string
  logoUrl: string | null
}

export const MAX_WEEKLY_QUOTA = 100

export interface MemberWatching {
  kind: 'movie' | 'episode'
  tmdbId: number
  title: string
  seasonNumber: number | null
  episodeNumber: number | null
  imageUrl: string | null
}

export type MemberDevice =
  | { kind: 'browser'; userAgent: string | null; lastSeenAt: string }
  | { kind: 'app'; client: string; device: string; lastSeenAt: string }

export interface MemberInvitationState {
  id: string
  expiresAt: string
}

export interface MemberSummary {
  id: string
  name: string
  email: string
  role: 'admin' | 'user'
  mustChangePassword: boolean
  autoApprove: boolean
  weeklyQuotas: WeeklyQuotas
  lastActiveAt: string | null
  watching: MemberWatching | null
  monthRequests: number
  invitation: MemberInvitationState | null
}

export interface MemberDetail extends MemberSummary {
  monthWatched: number
  recentRequests: Array<{ id: string; mediaKey: string; title: string; imageUrl: string | null }>
  devices: MemberDevice[]
}

export interface MusicPageState {
  request: RequestSummary | null
  follow: Subscription | null
  tracks: LibraryTrack[]
  heldAlbum: LibraryAlbum | null
  artistAlbums: LibraryAlbum[]
  savedAlbumKeys: string[]
  favoriteKeys: string[]
  albumRequests: RequestSummary[]
}

export interface MusicChartEntry extends MusicChartItem {
  held: boolean
}

export interface OnboardingStatus {
  required: boolean
  steps: {
    downloader: {
      done: boolean
      hosted: boolean
      selfHostedCount: number
    }
    indexer: {
      done: boolean
      count: number
    }
    storage: {
      done: boolean
      count: number
      healthyCount: number
    }
  }
}
