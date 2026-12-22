import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import type { TmdbTitleRef } from '@server/modules/metadata'
import type { ConnectorAuthChallenge } from '@shared/types/acquisition'
import type {
  AuthorFollowFormat,
  ConnectorKind,
  ConnectorLoginPurpose,
  ConnectorLoginStatus,
  ConnectorPlaylist,
  ConnectorStatus,
  ConnectorSyncResult,
  FilmMatchSource,
  ImportListFrequency,
  ImportListProvider,
  SubscriptionAction,
  SubscriptionCheckResult,
  SubscriptionItemState,
  SubscriptionScope,
  SubscriptionSource,
} from '@shared/types/subscriptions'

export interface SubscriptionRecord {
  id: string
  userId: string
  source: SubscriptionSource
  sourceKey: string
  itemId: string | null
  connectorId: string | null
  listId: string | null
  action: SubscriptionAction
  scope: SubscriptionScope | null
  bookFormats: AuthorFollowFormat | null
  title: string | null
  url: string | null
  frequency: ImportListFrequency | null
  newCount: number
  lastResult: SubscriptionCheckResult | null
  lastError: string | null
  nextCheckAt: number | null
  checkedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface DueSubscriptionRecord extends SubscriptionRecord {
  memberIsAdmin: boolean
}

export interface SubscriptionItemRecord {
  itemId: string
  state: SubscriptionItemState
  firstSeenAt: number
}

export interface FilmMatchCorrectionRecord {
  id: string
  source: FilmMatchSource
  sourceId: string
  mediaKey: string | null
  correctedBy: string | null
  createdAt: number
  updatedAt: number
}

export interface HandledSubscriptionItem {
  subscriptionId: string
  userId: string
  source: SubscriptionSource
  sourceKey: string
  itemId: string
  state: SubscriptionItemState
  firstSeenAt: number
}

export type SubscriptionPatch = Partial<
  Pick<
    SubscriptionRecord,
    | 'action'
    | 'scope'
    | 'bookFormats'
    | 'itemId'
    | 'title'
    | 'frequency'
    | 'listId'
    | 'nextCheckAt'
    | 'lastResult'
    | 'lastError'
    | 'checkedAt'
  >
>

export interface SubscriptionsRepo {
  listForUser(userId: string, sources?: readonly SubscriptionSource[]): Promise<SubscriptionRecord[]>
  pageForUser(
    userId: string,
    sources: readonly SubscriptionSource[],
    window: PageWindow,
  ): Promise<PageOf<SubscriptionRecord>>
  get(id: string): Promise<SubscriptionRecord | null>
  find(userId: string, source: SubscriptionSource, sourceKey: string): Promise<SubscriptionRecord | null>
  listLive(source: SubscriptionSource, limit: number): Promise<SubscriptionRecord[]>
  findByList(listId: string): Promise<SubscriptionRecord | null>
  listForConnector(connectorId: string): Promise<SubscriptionRecord[]>
  keptItems(itemIds: readonly string[]): Promise<Set<string>>
  moveItem(fromItemId: string, toItemId: string, now: number): Promise<void>
  subscribe(record: SubscriptionRecord): Promise<SubscriptionRecord>
  create(record: SubscriptionRecord): Promise<SubscriptionRecord | null>
  update(id: string, patch: SubscriptionPatch, now: number): Promise<SubscriptionRecord | null>
  remove(id: string): Promise<SubscriptionRecord | null>
  markSeen(id: string): Promise<void>
  listDue(now: number, limit: number, sources: readonly SubscriptionSource[]): Promise<DueSubscriptionRecord[]>
  recordCheck(
    id: string,
    check: {
      added: number
      checkedAt: number | null
      nextCheckAt: number | null
      result?: SubscriptionCheckResult | null
      error?: string | null
    },
  ): Promise<void>
  items(subscriptionId: string): Promise<Map<string, SubscriptionItemRecord>>
  recordItems(
    subscriptionId: string,
    items: ReadonlyArray<{ itemId: string; state: SubscriptionItemState }>,
    now: number,
  ): Promise<void>
  forgetItemsExcept(subscriptionId: string, itemIds: readonly string[]): Promise<void>
  filmMatchCorrections(source: FilmMatchSource): Promise<FilmMatchCorrectionRecord[]>
  filmMatchCorrectionsForMediaKeys(mediaKeys: readonly string[]): Promise<FilmMatchCorrectionRecord[]>
  saveFilmMatchCorrection(
    input: { source: FilmMatchSource; sourceId: string; mediaKey: string | null; correctedBy: string | null },
    now: number,
  ): Promise<FilmMatchCorrectionRecord>
  handledItems(itemIds: readonly string[]): Promise<HandledSubscriptionItem[]>
  forgetItem(subscriptionId: string, itemId: string, now: number): Promise<void>
  moveHandledItem(
    subscriptionId: string,
    fromItemId: string,
    toItemId: string,
    state: SubscriptionItemState,
    now: number,
  ): Promise<void>
}

export interface ConnectorRecord {
  id: string
  userId: string
  kind: ConnectorKind
  externalAccountId: string
  displayName: string
  avatarUrl: string | null
  settings: Record<string, string>
  credentialsEncrypted: string | null
  status: ConnectorStatus
  enabled: boolean
  lastSyncedAt: string | null
  lastError: string | null
  lastResult: ConnectorSyncResult | null
  playlists: ConnectorPlaylist[]
  createdAt: string
  updatedAt: string
}

export interface ConnectorsRepo {
  list(userId: string): Promise<ConnectorRecord[]>
  get(userId: string, id: string): Promise<ConnectorRecord | null>
  findByKind(userId: string, kind: ConnectorKind): Promise<ConnectorRecord | null>
  listEnabled(): Promise<ConnectorRecord[]>
  save(
    userId: string,
    kind: ConnectorKind,
    input: Omit<
      ConnectorRecord,
      'id' | 'userId' | 'kind' | 'lastSyncedAt' | 'lastError' | 'lastResult' | 'playlists' | 'createdAt' | 'updatedAt'
    >,
  ): Promise<ConnectorRecord>
  updateState(
    userId: string,
    id: string,
    input: { enabled?: boolean; status?: ConnectorStatus; settings?: Record<string, string> },
    expectedUpdatedAt?: string,
  ): Promise<ConnectorRecord | null>
  delete(userId: string, id: string, expectedUpdatedAt: string): Promise<boolean>
  markSynced(id: string, result: ConnectorSyncResult | null, error: string | null): Promise<void>
  updateCredentials(id: string, credentialsEncrypted: string): Promise<void>
  setPlaylists(id: string, playlists: readonly ConnectorPlaylist[]): Promise<void>
}

export interface ConnectorLoginAttemptRecord {
  id: string
  userId: string
  kind: string
  purpose: ConnectorLoginPurpose
  method: string
  stateEncrypted: string | null
  challenge: ConnectorAuthChallenge | null
  status: ConnectorLoginStatus
  expiresAt: string
  createdAt: string
  updatedAt: string
  responseHash?: string | null
  responseSubmittedAt?: string | null
}

export interface ConnectorLoginAttemptsRepo {
  create(record: ConnectorLoginAttemptRecord): Promise<void>
  get(userId: string, id: string): Promise<ConnectorLoginAttemptRecord | null>
  update(
    userId: string,
    id: string,
    patch: Partial<
      Pick<
        ConnectorLoginAttemptRecord,
        'stateEncrypted' | 'challenge' | 'status' | 'expiresAt' | 'updatedAt' | 'responseHash' | 'responseSubmittedAt'
      >
    >,
  ): Promise<ConnectorLoginAttemptRecord | null>
}

export interface ImportedLibraryEntry {
  sourceId: string
  status: 'wish' | 'collect'
  title: string
  aliases: string[]
  year: string | null
  markedAt: string | null
}

export interface LibraryEntryImporter {
  fetchEntries(profileId: string): Promise<ImportedLibraryEntry[]>
}

export type ImportListEntry = ({ type: 'tmdb' } & TmdbTitleRef) | { type: 'letterboxd'; slug: string }

export interface ImportListFetcher {
  fetch(
    provider: Exclude<ImportListProvider, 'tmdb'>,
    externalId: string,
  ): Promise<{ title: string; entries: ImportListEntry[] }>
}

export interface TraktTokens {
  accessToken: string
  refreshToken: string
  expiresAt: string
}

export interface TraktDeviceCode {
  deviceCode: string
  userCode: string
  verificationUrl: string
  expiresIn: number
  interval: number
}

export type TraktDevicePoll =
  | { status: 'authorized'; tokens: TraktTokens }
  | { status: 'pending' | 'slow_down' | 'denied' | 'expired' }

export interface TraktItem extends TmdbTitleRef {
  at: string | null
}

export interface TraktLibrary {
  watchlist: TraktItem[]
  watched: TraktItem[]
  inProgress: TraktItem[]
  lists: Array<{ name: string; items: TraktItem[] }>
}

export interface TraktGateway {
  startDeviceLogin(): Promise<TraktDeviceCode>
  pollDeviceLogin(deviceCode: string): Promise<TraktDevicePoll>
  refresh(refreshToken: string): Promise<TraktTokens>
  account(accessToken: string): Promise<{ username: string; name: string; avatarUrl: string | null }>
  library(accessToken: string): Promise<TraktLibrary>
}

export interface MusicProfile {
  externalAccountId: string
  displayName: string
  avatarUrl: string | null
}

export interface MusicPlaylist {
  externalId: string
  title: string
  description: string | null
  coverUrl: string | null
  ownerName: string | null
  trackCount: number
  remoteUpdatedAt: string | null
}

export interface MusicPlaylistTrack {
  provider: string
  externalId: string
  title: string
  artists: string[]
  coverUrl: string | null
  durationMs: number | null
  release: {
    externalId: string
    title: string
    artists: string[]
    releaseDate: string | null
    coverUrl: string | null
    discNumber: number | null
    trackNumber: number | null
  } | null
}

export interface MusicRelease {
  externalId: string
  title: string
  artists: string[]
  releaseDate: string | null
  coverUrl: string | null
}

export interface MusicProfileSource {
  findProfile(input: string): Promise<MusicProfile[]>
  listPlaylists(profileId: string): Promise<MusicPlaylist[]>
  listTracks(playlistId: string): Promise<MusicPlaylistTrack[]>
  getReleases(releaseIds: string[]): Promise<MusicRelease[]>
}

export interface Subscriptions {
  subscriptionsRepo: SubscriptionsRepo
  connectorsRepo: ConnectorsRepo
  connectorLoginAttemptsRepo: ConnectorLoginAttemptsRepo
}
