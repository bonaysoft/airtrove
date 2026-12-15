import type { ConnectorAuthChallenge, ConnectorAuthMode, ConnectorCapability, MusicSourceSummary } from './acquisition'

export type ConnectorKind = string
export const CONNECTOR_STATUSES = ['connected', 'reauth_required', 'error'] as const
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number]

export const CONNECTOR_LOGIN_PURPOSES = ['connector', 'music_source'] as const
export type ConnectorLoginPurpose = (typeof CONNECTOR_LOGIN_PURPOSES)[number]

export interface MusicSourceSignIn {
  attempt: ConnectorLoginAttempt
  source: MusicSourceSummary | null
}

export interface MusicProfileSummary {
  platform: string
  profileId: string
  displayName: string
  avatarUrl: string | null
}

export interface MusicProfileConnectorInput {
  kind: string
  profileId: string
}

export interface DoubanConnectorInput {
  profileId: string
  enabled: boolean
  requestPolicy?: ImportPolicy
}

export interface LibraryImportSyncResult {
  capability: 'library.import'
  scanned: number
  imported: number
  saved: number
  watched: number
  unmatched: number
  pending: number
  remaining?: number
  requested?: number
}

export const IMPORT_POLICIES = ['save', 'request'] as const
export type ImportPolicy = (typeof IMPORT_POLICIES)[number]

export interface MusicPlaylistSyncResult {
  capability: 'music.playlists.read'
  playlists: number
  selectedPlaylists: number
  tracks: number
}

export type ConnectorSyncResult = LibraryImportSyncResult | MusicPlaylistSyncResult

export type ConnectorSyncJobStatus = 'queued' | 'running' | 'completed' | 'failed'

export interface ConnectorSyncJobSummary {
  id: string
  connectorId: string
  status: ConnectorSyncJobStatus
  result: ConnectorSyncResult | null
  error: string | null
  createdAt: string
  startedAt: string | null
  completedAt: string | null
}

export interface ConnectorPlaylist {
  id: string
  externalId: string
  title: string
  description: string | null
  coverUrl: string | null
  ownerName: string | null
  trackCount: number
  remoteUpdatedAt: number | null
}

export interface ConnectorSummary {
  id: string
  kind: ConnectorKind
  displayName: string
  avatarUrl: string | null
  externalAccountId: string
  authModes: ConnectorAuthMode[]
  capabilities: ConnectorCapability[]
  status: ConnectorStatus
  enabled: boolean
  lastSyncedAt: string | null
  lastError: string | null
  lastResult: ConnectorSyncResult | null
  requestPolicy: ImportPolicy | null
  imported: { saved: number; watched: number } | null
  createdAt: string
  updatedAt: string
}

export const CONNECTOR_LOGIN_STATUSES = ['pending', 'connected', 'expired', 'failed'] as const
export type ConnectorLoginStatus = (typeof CONNECTOR_LOGIN_STATUSES)[number]

export interface ConnectorLoginAttempt {
  id: string
  kind: ConnectorKind
  method: ConnectorAuthMode
  status: ConnectorLoginStatus
  challenge: ConnectorAuthChallenge | null
  expiresAt: string
}

export interface ConnectorProviderSummary {
  kind: ConnectorKind
  authModes: ConnectorAuthMode[]
  capabilities: ConnectorCapability[]
}

export interface MusicAutomaticRequests {
  enabled: boolean
  checkedAt: string | null
}

export interface MusicAutomaticRequestsResult {
  automaticRequests: MusicAutomaticRequests
  requested: number
  unmatched: number
}
export const SUBSCRIPTION_SUBJECTS = ['artist', 'author', 'series'] as const
export type SubscriptionSubject = (typeof SUBSCRIPTION_SUBJECTS)[number]
export const SUBSCRIPTION_MODES = ['notify', 'auto'] as const
export type SubscriptionMode = (typeof SUBSCRIPTION_MODES)[number]
export const SUBSCRIPTION_SCOPES = ['new', 'all'] as const
export type SubscriptionScope = (typeof SUBSCRIPTION_SCOPES)[number]
export const SUBSCRIPTION_SOURCES = ['artist', 'author', 'series', 'list', 'playlist', 'account'] as const
export type SubscriptionSource = (typeof SUBSCRIPTION_SOURCES)[number]
export const SUBSCRIPTION_ACTIONS = ['mark', 'notify', 'request'] as const
export type SubscriptionAction = (typeof SUBSCRIPTION_ACTIONS)[number]
export const SUBSCRIPTION_ITEM_STATES = ['seen', 'watched', 'requested', 'skipped', 'waiting'] as const
export type SubscriptionItemState = (typeof SUBSCRIPTION_ITEM_STATES)[number]
export interface SubscriptionCheckResult {
  scanned: number
  added: number
  saved: number
  watched: number
  requested: number
  unmatched: number
  pending: number
  held: number
  remaining?: number
}

export const AUTHOR_FOLLOW_FORMATS = ['ebook', 'audiobook', 'both'] as const
export type AuthorFollowFormat = (typeof AUTHOR_FOLLOW_FORMATS)[number]

export interface Subscription {
  id: string
  subject: SubscriptionSubject
  subjectKey: string
  mode: SubscriptionMode
  scope: SubscriptionScope | null
  bookFormats: AuthorFollowFormat | null
  title: string
  subtitle: string | null
  imageUrl: string | null
  newCount: number
  createdAt: string
}

export interface SubscriptionInput {
  mode?: SubscriptionMode
  scope?: SubscriptionScope
  bookFormats?: AuthorFollowFormat
}

export interface TraktDeviceLogin {
  id: string
  status: 'pending' | 'connected' | 'expired' | 'denied'
  userCode: string
  verificationUrl: string
  interval: number
  expiresAt: string
  connector: ConnectorSummary | null
}

export const IMPORT_LIST_PROVIDERS = ['letterboxd', 'tmdb', 'mdblist'] as const
export type ImportListProvider = (typeof IMPORT_LIST_PROVIDERS)[number]

export const IMPORT_LIST_FREQUENCIES = ['daily', 'weekly'] as const
export type ImportListFrequency = (typeof IMPORT_LIST_FREQUENCIES)[number]

export interface ImportListSyncResult {
  scanned: number
  added: number
  requested: number
  unmatched: number
  pending: number
  remaining?: number
}

export interface ImportListSummary {
  id: string
  provider: ImportListProvider
  url: string
  title: string
  frequency: ImportListFrequency
  policy: ImportPolicy
  itemCount: number
  inLibraryCount: number
  lastSyncedAt: string | null
  lastError: string | null
  lastResult: ImportListSyncResult | null
  createdAt: string
  updatedAt: string
}

export interface ImportListSyncSummary {
  id: string
  importListId: string
  status: ConnectorSyncJobStatus
  error: string | null
  createdAt: string
  startedAt: string | null
  completedAt: string | null
}

export interface ImportListInput {
  url: string
  frequency: ImportListFrequency
  policy: ImportPolicy
}
