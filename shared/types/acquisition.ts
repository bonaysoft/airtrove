import type { DownloadStatus } from '../downloads'
import type { MediaSearchItem } from './metadata'
import type { HostedAttachment, HostedQueueReason } from './platform'
import type { DownloadUploadPartGrant } from './storage'

export type ConnectorCapability = 'library.import' | 'music.playlists.read' | 'music.tracks.download'
export type ConnectorAuthMode = string

export const MUSIC_SOURCE_STATUSES = ['connected', 'reauth_required', 'error'] as const
export type MusicSourceStatus = (typeof MUSIC_SOURCE_STATUSES)[number]

export interface MusicSourceSummary {
  id: string
  platform: string
  externalAccountId: string
  displayName: string
  avatarUrl: string | null
  status: MusicSourceStatus
  enabled: boolean
  priority: number
  healthMessage: string | null
  healthCheckedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MusicSourceProxy {
  supported: boolean
  url: string | null
  authenticated: boolean
}

export interface MusicSourcePlatformSummary {
  platform: string
  authModes: ConnectorAuthMode[]
}

export interface MusicSourceHealthCheck {
  status: MusicSourceStatus
  message: string | null
  checkedAt: string
}

export interface ConnectorAuthField {
  name: string
  type: 'text' | 'password'
  required: boolean
}

export type ConnectorAuthChallenge =
  | {
      type: 'qr'
      url: string
      format?: 'image'
      purpose: 'login' | 'verification'
      progress: 'waiting_scan' | 'waiting_confirmation'
      expiresAt: string
    }
  | {
      type: 'form'
      action: string
      fields: ConnectorAuthField[]
      expiresAt: string
    }
  | {
      type: 'redirect'
      url: string
      expiresAt: string
    }
  | {
      type: 'device'
      url: string
      userCode: string
      interval: number
      expiresAt: string
    }

export type MusicDownloadQuality = 'standard' | 'exhigh' | 'lossless' | 'hires'

export type DownloadSearchTarget = 'music' | 'ebook' | 'audiobook'

export interface IndexerSearchItem {
  id: string
  resourceRef?: string
  resourceRefExpiresAt?: string
  downloadTarget: DownloadSearchTarget | null
  title: string
  fileName: string | null
  indexer: string
  size: number | null
  seeders: number | null
  leechers: number | null
  files: number | null
  protocol: string | null
  publishDate: string | null
  downloadUrl: string | null
  magnetUrl: string | null
  infoUrl: string | null
  infoHash: string | null
  categories: string[]
  categoryIds: number[]
  indexerFlags: string[]
  imdbId: number | null
  tmdbId: number | null
  tvdbId: number | null
}

export interface Torrent {
  id: string
  mediaKey?: string
  expiresAt?: string
  title: string
  size: number | null
  publishDate: string | null
  quality: {
    resolution: '2160p' | '1080p' | '720p' | '480p' | '360p' | 'other'
    source: string
    codec: string | null
    hdr: string | null
    audio: string | null
    tier: 'excellent' | 'good' | 'watchable' | 'poor' | 'unknown'
    warnings: Array<'lowQualitySource' | 'screenerSource'>
  }
  availability: {
    tier: 'high' | 'medium' | 'low' | 'none' | 'unknown'
  }
  links: {
    self: string
  }
  resourceRef?: string
  resourceRefExpiresAt?: string
}

export interface TorrentFull extends Torrent {
  indexer: string
  downloadTarget: DownloadSearchTarget | null
  fileName: string | null
  seeders: number | null
  leechers: number | null
  files: number | null
  sourceType: 'magnet' | 'torrent_url'
  infoUrl: string | null
  categories: string[]
  categoryIds: number[]
  indexerFlags: string[]
  imdbId: number | null
  tmdbId: number | null
  tvdbId: number | null
}

export const INDEXER_KINDS = ['prowlarr', 'knaben', 'jackett', 'torznab', 'yts', 'torrentscsv', 'subsplease'] as const
export type IndexerKind = (typeof INDEXER_KINDS)[number]
export const INDEXER_CHECK_KINDS = ['probe', 'search'] as const
export type IndexerCheckKind = (typeof INDEXER_CHECK_KINDS)[number]
export const DEFAULT_KNABEN_ENDPOINT = 'https://api.knaben.org/v1'

export const INDEXER_MEDIA_KINDS = ['video', 'music', 'book'] as const
export type IndexerMediaKind = (typeof INDEXER_MEDIA_KINDS)[number]

export interface IndexerSummary {
  id: string
  description: string | null
  kind: IndexerKind
  endpoint: string
  enabled: boolean
  builtIn: boolean
  priority: number
  mediaKinds: IndexerMediaKind[]
  healthStatus: 'unknown' | 'online' | 'offline'
  healthMessage: string | null
  healthCheckedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface IndexerDetails extends IndexerSummary {
  credentials: Record<string, string>
  options: Record<string, string>
}

export interface IndexerHealth {
  status: 'unknown' | 'online' | 'offline'
  message: string | null
  checkedAt: string | null
}

export interface IndexerInput {
  description?: string
  kind: IndexerKind
  endpoint: string
  credentials: Record<string, string>
  options: Record<string, string>
  enabled: boolean
  priority?: number
  mediaKinds?: IndexerMediaKind[]
}

export interface IndexerCheck {
  checkedAt: string
  ok: boolean
  latencyMs: number
  message: string | null
}

export interface IndexerActivity {
  indexerId: string
  checks: IndexerCheck[]
  averageLatencyMs: number | null
  failingSince: string | null
  requestsFoundThisWeek: number
  averageResults: number | null
}

export interface SaveTarget {
  url: string
}

export const DOWNLOADER_KINDS = ['agent', 'hosted'] as const
export type DownloaderKind = (typeof DOWNLOADER_KINDS)[number]
export const NODE_DOWNLOADER_KINDS: readonly DownloaderKind[] = ['agent', 'hosted']
export const ADMIN_DOWNLOADER_KINDS = ['agent'] as const satisfies readonly DownloaderKind[]
export const HOSTED_DOWNLOADER_KIND = 'hosted' satisfies DownloaderKind
export type DownloadSourceType = 'http' | 'magnet' | 'torrent_url'

export const DOWNLOAD_UPLOAD_STATUSES = ['open', 'completed', 'canceled'] as const
export type DownloadUploadStatus = (typeof DOWNLOAD_UPLOAD_STATUSES)[number]

export interface DownloadUploadSession {
  id: string
  downloadId: string
  storageId: string
  objectKey: string
  fileName: string
  contentType: string | null
  fileIdx: number | null
  totalBytes: number
  partSizeBytes: number
  partCount: number
  status: DownloadUploadStatus
  resultEtag: string | null
  expiresAt: number
  completedAt: number | null
  canceledAt: number | null
  createdAt: number
  updatedAt: number
  parts?: DownloadUploadPartGrant[]
  uploadMode?: 'content_range'
  uploadUrl?: string
}

interface LocalDownloadBase {
  id: string
  expiresAt: string
  links: { self: string }
}

export type LocalDownload = LocalDownloadBase &
  ({ kind: 'magnet'; href: string } | { kind: 'file'; href: string; filename: string; mediaType: string })

export interface DownloaderChoice {
  id: string
  description: string | null
  kind: DownloaderKind
  supportedSourceTypes: DownloadSourceType[]
  enabled: boolean
  healthStatus: 'unknown' | 'online' | 'offline'
}

export interface DownloaderSummary extends DownloaderChoice {
  endpoint: string
  healthMessage: string | null
  healthCheckedAt: string | null
  node: DownloaderNode | null
  attachment?: HostedAttachment
  activity?: DownloaderActivity
  createdAt: string
  updatedAt: string
}

export interface DownloaderActivity {
  activeCount: number
  unfinishedCount: number
  downloadBps: number
  weekBytes: number
}

export const ENTITLEMENT_ENDED_ERROR = 'entitlement_ended'

export interface DownloaderNode {
  keyThumbprint: string
  nodeName: string | null
  joinedAt: string
  agentVersion: string | null
  platform: string | null
  lastSeenAt: string | null
}

export interface DownloaderJoinCode {
  id: string
  joinCode: string
  instanceUrl: string
  expiresAt: string
}

export interface DownloaderJoinCodeStatus {
  id: string
  downloaderId: string
  expiresAt: string
  usedAt: string | null
  revokedAt: string | null
}

export interface NodePublicKey {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
}

interface DownloaderJoinNode {
  nodePublicKey: NodePublicKey
  nodeName?: string
  agentVersion?: string
  platform?: string
}

export type DownloaderJoinInput = DownloaderJoinNode & { joinCode: string }

export interface DownloaderJoinResult {
  downloaderId: string
  links: { node: string }
  sessionUrl: string
  nodeKeyThumbprint: string
}

export interface DownloaderDetails extends DownloaderSummary {
  configuredCredentials: string[]
  options: Record<string, string>
}

export interface DownloaderHealth {
  status: 'unknown' | 'online' | 'offline'
  message: string | null
  checkedAt: string | null
}

export interface DownloaderInput {
  description?: string
  kind: DownloaderKind
  endpoint: string
  credentials: Record<string, string>
  options: Record<string, string>
  enabled: boolean
}

export const LEFT_OUT_REASONS = [
  'unsafe-path',
  'junk',
  'not-media',
  'wrong-format',
  'extra-video',
  'episode-in-film',
  'names-another-work',
  'no-episode-number',
  'no-track-match',
  'tags-not-album',
  'duration-mismatch',
  'performance-mismatch',
  'disc-mismatch',
  'folder-not-album',
  'not-this-book',
  'outside-folder',
  'duplicate-position',
  'chapter-gap',
  'chapter-count-mismatch',
] as const

export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number]

export interface LeftOutFile {
  path: string
  reason: LeftOutReason
}

export type DownloadTaskStatus = DownloadStatus

export interface DownloadTaskSummary {
  id: string
  downloaderId: string
  downloaderName: string
  downloaderKind: DownloaderKind
  sourceType: 'http' | 'magnet' | 'torrent_url'
  sourceUri: string
  name: string
  targetFolder: string
  category: string | null
  tags: string[]
  status: DownloadTaskStatus
  stage?: 'downloading' | 'uploading' | null
  downloadedBytes: number
  storageUploadedBytes: number
  totalBytes: number | null
  downloadBps: number
  storageUploadBps: number
  errorMessage: string | null
  outputObjectId?: string | null
}

export interface DownloadTaskPage {
  items: DownloadTaskSummary[]
  total: number
  page: number
  pageSize: number
}

export interface DownloadSummary extends Omit<DownloadTaskSummary, 'sourceUri' | 'downloaderKind'> {
  media?: MediaSearchItem
  downloaderKind: DownloaderKind | null
  queueReason?: HostedQueueReason
  managementSupported: boolean
  monitoringSupported: boolean
  submissionRecoverySupported: boolean
  pollingRequired: boolean
  resourceKey: string
  resourceKind: 'search_result' | 'music_track'
  leftOutFiles: LeftOutFile[]
}

export interface DownloadFile {
  fileIdx: number
  path: string
  sizeBytes: number
  links: { stream: string }
}

export interface DownloadPage {
  items: DownloadSummary[]
  total: number
  page: number
  pageSize: number
}

export interface CreateDownloadInput {
  downloaderId: string
  uri: string
  sourceType: DownloadSourceType
  title?: string
  category?: string
  targetSubdirectory?: string
  tags?: string[]
}

export interface CreateDownloadResult {
  downloaderId: string
  status: 'queued' | 'submitted'
  downloadRecordId?: string
}

export const AVAILABILITY_STATES = ['available', 'downloading', 'requested', 'none'] as const
export type AvailabilityState = (typeof AVAILABILITY_STATES)[number]

export interface AdminDownloadTask {
  id: string
  status: DownloadTaskStatus
  stage: 'downloading' | 'uploading' | null
  name: string
  resourceKind: 'release' | 'music_track'
  resourceKey: string
  downloaderId: string
  downloaderName: string
  requester: { id: string; name: string }
  request: {
    id: string
    title: string
    year: string | null
    imageUrl: string | null
    seasonNumber: number | null
    indexer: string | null
    grade: string | null
  } | null
  media: { title: string; year: string | null; imageUrl: string | null; seasonNumber: number | null } | null
  infoHash: string | null
  totalBytes: number | null
  downloadedBytes: number
  storageUploadedBytes: number
  downloadBps: number
  storageUploadBps: number
  pausable: boolean
  error: string | null
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export type DownloadTaskGroup = 'active' | 'queued' | 'completed' | 'failed'

export interface AdminDownloadTaskPage {
  items: AdminDownloadTask[]
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number }
  counts: Record<'all' | DownloadTaskGroup, number>
}

export interface AdminDownloadTaskDetails extends AdminDownloadTask {
  storage: { id: string; name: string } | null
  destination: string | null
  pieces: { count: number; length: number } | null
  files: Array<{ path: string; sizeBytes: number }>
  watch: AdminDownloadTaskWatch | null
}

export type AdminDownloadTaskWatch =
  | { kind: 'movie'; tmdbId: number }
  | { kind: 'episode'; tmdbId: number; seasonNumber: number; episodeNumber: number }
