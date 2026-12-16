import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { FailureStreaks } from '@server/kernel/health'
import type { HostedUsageRecord } from '@server/modules/platform'
import type { DownloadStatus } from '@shared/downloads'
import type {
  ConnectorAuthChallenge,
  ConnectorAuthMode,
  CreateDownloadInput,
  DownloaderInput,
  DownloaderKind,
  DownloadUploadStatus,
  IndexerInput,
  IndexerKind,
  IndexerMediaKind,
  IndexerSearchItem,
  LeftOutFile,
  MusicDownloadQuality,
  MusicSourceStatus,
  NodePublicKey,
} from '@shared/types/acquisition'
import type { RequestKind } from '@shared/types/common'
import type { MusicExternalId } from '@shared/types/metadata'
import type { HostedAttachment } from '@shared/types/platform'
import type {
  MusicAvailabilityReason,
  MusicDownloadStatus,
  MusicLibraryRelease,
  MusicLibraryTrack,
  MusicReleaseKind,
} from '@shared/types/shelf'
import type { DownloadRecord } from './domain/download'
import type { StreamLayout } from './domain/download-stream'
import type { MusicProxy } from './domain/music-proxy'

export type { FailureStreak, FailureStreaks } from '@server/kernel/health'
export type { HostedUsageRecord } from '@server/modules/platform'
export type { DownloadRecord, DownloadSpec } from './domain/download'
export type { DownloadStatus }

export interface ConnectorConfig {
  endpoint: string
  credentials: Record<string, string>
  options: Record<string, string>
}

export interface DownloaderGateway {
  readonly supportedSourceTypes: ReadonlyArray<CreateDownloadInput['sourceType']>
  readonly supportsIdempotentSubmission?: boolean
  submit(config: ConnectorConfig, input: CreateDownloadInput, idempotencyKey?: string): Promise<void>
}

export class DownloadSubmissionRejectedError extends Error {}
export class DownloadSubmissionUnknownError extends Error {}
export class IndexerSearchError extends Error {}

export interface DownloadsRepo {
  findByIdempotency(userId: string, key: string): Promise<DownloadRecord | null>
  create(record: DownloadRecord): Promise<boolean>
  get(userId: string, id: string): Promise<DownloadRecord | null>
  findById(id: string): Promise<DownloadRecord | null>
  forgetRequester(requestId: string): Promise<void>
  forgetMember(userId: string): Promise<void>
  listForMedia(mediaKeys: readonly string[], statuses: readonly DownloadStatus[]): Promise<DownloadRecord[]>
  getAssigned(downloaderId: string, id: string): Promise<DownloadRecord | null>
  listAssigned(downloaderId: string, statuses: readonly DownloadStatus[]): Promise<DownloadRecord[]>
  listAutoRoutedInQueue(downloaderId: string, limit: number): Promise<DownloadRecord[]>
  listPausedBefore(before: string, limit: number): Promise<DownloadRecord[]>
  listReconciliationCandidates(limit: number): Promise<DownloadRecord[]>
  list(
    userId: string,
    input: { status?: DownloadStatus; page: number; pageSize: number },
  ): Promise<{ items: DownloadRecord[]; total: number }>
  update(
    userId: string,
    id: string,
    expectedUpdatedAt: string,
    patch: Partial<DownloadRecord>,
  ): Promise<DownloadRecord | null>
  delete(userId: string, id: string, expectedUpdatedAt: string): Promise<boolean>
  listByIdempotencyPrefix(
    userId: string,
    prefix: string,
    statuses?: readonly DownloadStatus[],
  ): Promise<DownloadRecord[]>
  listForRequest(requestId: string): Promise<DownloadRecord[]>
  countByIndexerSince(since: string): Promise<Record<string, number>>
  listOnNode(downloaderNodeId: string, statuses: readonly DownloadStatus[]): Promise<DownloadRecord[]>
  failUnfinished(downloaderId: string, error: string, now: string): Promise<DownloadRecord[]>
  recordLeftOutFiles(id: string, files: LeftOutFile[]): Promise<void>
  listAll(
    filter: AdminDownloadFilter & { statuses?: readonly DownloadStatus[]; page: number; pageSize: number },
  ): Promise<{ items: OwnedDownloadRecord[]; total: number }>
  findOwnedById(id: string): Promise<OwnedDownloadRecord | null>
  countByStatus(filter: AdminDownloadFilter): Promise<Partial<Record<DownloadStatus, number>>>
  activityByDownloader(since: string): Promise<DownloaderActivityRecord[]>
}

export interface AdminDownloadFilter {
  downloaderId?: string
  requesterId?: string
}

export interface OwnedDownloadRecord extends DownloadRecord {
  ownerName: string
}

export interface DownloaderActivityRecord {
  downloaderId: string
  activeCount: number
  unfinishedCount: number
  downloadBps: number
  weekBytes: number
}

export interface ReleaseSearchRecord {
  id: string
  userId: string
  querySignature: string
  releases: { id: string; item: IndexerSearchItem }[]
  expiresAt: string
  createdAt: string
}

export interface ReleaseSearchesRepo {
  save(record: ReleaseSearchRecord): Promise<void>
  get(userId: string, id: string, now: number): Promise<ReleaseSearchRecord | null>
  findRelease(
    userId: string,
    releaseId: string,
    now: number,
  ): Promise<{ item: IndexerSearchItem; expiresAt: string } | null>
  purgeExpired(now: number, limit: number): Promise<number>
}

export interface IndexerSearchInput {
  query: string
  searchType?: 'search' | 'audiosearch' | 'booksearch'
  categories?: number[]
  title?: string
  year?: string
  aliases?: string[]
  kind?: 'movie' | 'tv'
  imdbId?: string
  tmdbId?: number
  tvdbId?: number
}

export type ResolvedDownloadSource = Pick<CreateDownloadInput, 'uri' | 'sourceType'>

export interface IndexerGateway {
  search(config: ConnectorConfig, input: IndexerSearchInput): Promise<IndexerSearchItem[]>
  probe(config: ConnectorConfig): Promise<void>
  matchesDownloadUrl(config: ConnectorConfig, uri: string): boolean
  resolveDownloadSource(config: ConnectorConfig, uri: string): Promise<ResolvedDownloadSource | null>
}

export interface FulfilmentSearchOutcome<T> {
  choice: T | null
  indexerId: string | null
  releases: IndexerSearchItem[]
  answered: boolean
}

export class IndexerNotConfiguredError extends Error {
  constructor() {
    super('No enabled indexers are configured.')
    this.name = 'IndexerNotConfiguredError'
  }
}

export type ConnectorHealthStatus = 'unknown' | 'online' | 'offline'

export interface ConnectorHealthPatch {
  status: 'online' | 'offline'
  message: string
  checkedAt: string
}

export interface DownloaderRecord {
  id: string
  description: string | null
  kind: DownloaderKind
  config: ConnectorConfig
  enabled: boolean
  healthStatus: ConnectorHealthStatus
  healthMessage: string | null
  healthCheckedAt: string | null
  node: DownloaderNodeRecord | null
  nodes: DownloaderNodeRecord[]
  attachment: HostedAttachment | null
  createdAt: string
  updatedAt: string
}

export interface DownloaderNodeRecord {
  id: string
  publicKey: NodePublicKey
  keyThumbprint: string
  nodeName: string | null
  agentVersion: string | null
  platform: string | null
  joinedAt: string
  lastSeenAt: string | null
}

export interface DownloaderNodePresence {
  nodeId?: string | null
  online: boolean
  at: string
  agentVersion?: string | null
  platform?: string | null
}

export interface DownloadersRepo extends FailureStreaks {
  sealUnsealedCredentials(): Promise<number>
  list(): Promise<DownloaderRecord[]>
  get(id: string): Promise<DownloaderRecord | null>
  getEnabled(id: string): Promise<DownloaderRecord | null>
  listEnabled(): Promise<DownloaderRecord[]>
  create(input: DownloaderInput): Promise<DownloaderRecord>
  update(id: string, input: DownloaderInput, expectedUpdatedAt: string): Promise<DownloaderRecord | null>
  delete(id: string, expectedUpdatedAt: string): Promise<boolean>
  setHealth(id: string, health: ConnectorHealthPatch): Promise<DownloaderRecord | null>
  recordNodePresence(id: string, presence: DownloaderNodePresence): Promise<void>
  issueJoinCode(input: {
    id: string
    downloaderId: string
    codeHash: string
    expiresAt: number
    now: number
  }): Promise<void>
  findJoinCode(codeHash: string, now: number): Promise<{ id: string; downloaderId: string } | null>
  getJoinCode(
    downloaderId: string,
    id: string,
  ): Promise<{ id: string; expiresAt: number; usedAt: number | null; revokedAt: number | null } | null>
  bindNode(input: {
    joinCodeId: string
    downloaderId: string
    node: DownloaderNodeRecord
    replace: boolean
    now: number
  }): Promise<DownloaderRecord | null>
  getHosted(): Promise<DownloaderRecord | null>
  ensureHosted(input: { description: string; now: string }): Promise<DownloaderRecord>
  provisionHosted(id: string, attachment: HostedAttachment | null, now: string): Promise<DownloaderRecord | null>
  revokeHosted(id: string, now: number): Promise<DownloaderRecord | null>
}

export interface HostedUsageRepo {
  get(period: string): Promise<HostedUsageRecord>
  add(period: string, input: { downloadedBytes: number; uploadedBytes: number; now: number }): Promise<void>
}

export interface NodeProof {
  publicKey: NodePublicKey
  keyThumbprint: string
  jti: string
  iat: number
}

export interface NodeProofVerifier {
  verify(proof: string | undefined, request: { method: string; url: string }): Promise<NodeProof>
}

export class InvalidNodeProofError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'InvalidNodeProofError'
  }
}

export interface IndexerRecord {
  id: string
  description: string | null
  kind: IndexerKind
  config: ConnectorConfig
  enabled: boolean
  healthStatus: ConnectorHealthStatus
  healthMessage: string | null
  healthCheckedAt: string | null
  priority: number
  mediaKinds: IndexerMediaKind[]
  createdAt: string
  updatedAt: string
}

export interface IndexerCheckInput {
  indexerId: string
  kind: 'probe' | 'search'
  checkedAt: number
  ok: boolean
  latencyMs: number
  resultCount?: number | null
  message?: string | null
}

export interface IndexerChecksRepo {
  add(input: IndexerCheckInput): Promise<void>
  listSince(since: number): Promise<Array<Required<IndexerCheckInput>>>
  deleteBefore(before: number): Promise<void>
}

export interface IndexersRepo extends FailureStreaks {
  sealUnsealedCredentials(): Promise<number>
  list(): Promise<IndexerRecord[]>
  get(id: string): Promise<IndexerRecord | null>
  listEnabled(): Promise<IndexerRecord[]>
  create(input: IndexerInput): Promise<IndexerRecord>
  update(id: string, input: IndexerInput, expectedUpdatedAt: string): Promise<IndexerRecord | null>
  delete(id: string, expectedUpdatedAt: string): Promise<boolean>
  setHealth(id: string, health: ConnectorHealthPatch): Promise<IndexerRecord | null>
}

export interface MusicSourceRecord {
  id: string
  platform: string
  externalAccountId: string
  displayName: string
  avatarUrl: string | null
  credentialsEncrypted: string
  status: MusicSourceStatus
  enabled: boolean
  priority: number
  healthMessage: string | null
  healthCheckedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface SongAvailability {
  itemId: string
  status: MusicDownloadStatus
  reason: MusicAvailabilityReason | null
  providerCode: string | null
  providerDetails: Record<string, string | number | boolean | null>
  checkedAt: number | null
}

export interface SongAvailabilityRepo {
  forItems(musicSourceId: string, itemIds: readonly string[]): Promise<Map<string, SongAvailability>>
  save(musicSourceId: string, answers: readonly SongAvailability[]): Promise<void>
  clear(musicSourceId: string): Promise<void>
  moveItem(fromItemId: string, toItemId: string, now: number): Promise<void>
}

export interface MusicSourcesRepo {
  list(): Promise<MusicSourceRecord[]>
  get(id: string): Promise<MusicSourceRecord | null>
  findByPlatform(platform: string): Promise<MusicSourceRecord | null>
  save(input: {
    id: string
    platform: string
    externalAccountId: string
    displayName: string
    avatarUrl: string | null
    credentialsEncrypted: string
    now: number
  }): Promise<MusicSourceRecord>
  update(
    id: string,
    patch: Partial<
      Pick<
        MusicSourceRecord,
        'enabled' | 'priority' | 'status' | 'healthMessage' | 'healthCheckedAt' | 'displayName' | 'avatarUrl'
      >
    >,
    now: number,
    expectedCredentials?: string,
  ): Promise<MusicSourceRecord | null>
  delete(id: string, now: number): Promise<boolean>
}

export interface DownloadReconciliationQueue {
  enqueue(input: { userId: string; downloadId: string }, delaySeconds?: number): Promise<void>
}

export interface DownloadUploadPartRecord {
  partNumber: number
  etag: string
}

export interface DownloadUploadRecord {
  id: string
  downloadId: string
  storageId: string
  idempotencyKey: string | null
  requestHash: string | null
  objectKey: string
  fileName: string
  contentType: string | null
  fileIdx: number | null
  fileCount: number | null
  totalBytes: number
  partSizeBytes: number
  partCount: number
  providerUploadId: string
  status: DownloadUploadStatus
  completedParts: DownloadUploadPartRecord[]
  resultEtag: string | null
  expiresAt: number
  completedAt: number | null
  canceledAt: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface DownloadUploadsRepo {
  create(record: DownloadUploadRecord): Promise<boolean>
  get(downloadId: string, uploadId: string): Promise<DownloadUploadRecord | null>
  findByIdempotency(downloadId: string, idempotencyKey: string): Promise<DownloadUploadRecord | null>
  listByDownload(downloadId: string): Promise<DownloadUploadRecord[]>
  complete(
    downloadId: string,
    uploadId: string,
    expectedUpdatedAt: number,
    input: { parts: DownloadUploadPartRecord[]; resultEtag: string | null; completedAt: number },
  ): Promise<DownloadUploadRecord | null>
  cancel(
    downloadId: string,
    uploadId: string,
    expectedUpdatedAt: number,
    canceledAt: number,
  ): Promise<DownloadUploadRecord | null>
  listUnfiled(now: number, limit: number): Promise<Array<ArchivedFile & { uploadId: string }>>
  infoHashesOf(files: ReadonlyArray<{ storageId: string; objectKey: string }>): Promise<string[]>
  deferFiling(uploadId: string, retryAt: number): Promise<void>
}

export interface AgentTaskAssignment {
  type: 'task.assign'
  downloadId: string
  storageId: string
  uploadToken: string
  manifestUrl: string
  uploadBaseUrl: string
  resource: {
    sourceType: CreateDownloadInput['sourceType']
    uri: string
    title?: string
  }
  stream?: { fileIdx: number }
  acceptsTags: true
  issuedAt: number
}

export interface DownloaderHubStatus {
  online: boolean
  connectionCount: number
  connectedAt: string | null
  lastSeenAt: string | null
  agentVersion: string | null
}

export interface DownloaderHubGateway {
  getStatus(downloaderId: string): Promise<DownloaderHubStatus>
  assignTask(downloaderId: string, assignment: AgentTaskAssignment): Promise<{ delivered: boolean; queued: boolean }>
  cancelTask(downloaderId: string, downloadId: string, reason?: string): Promise<{ delivered: boolean }>
  abortTask(downloaderId: string, downloadId: string, reason?: string): Promise<{ delivered: boolean }>
  pauseTask(downloaderId: string, downloadId: string): Promise<{ delivered: boolean }>
  getStreamLayout(downloaderId: string, downloadId: string): Promise<StreamLayout | null>
  waitForPiece(downloaderId: string, input: StreamPieceWait): Promise<StreamPieceWaitResult>
  pieceStored(downloaderId: string, downloadId: string, piece: number): Promise<void>
  releaseStream(downloaderId: string, downloadId: string): Promise<void>
  closeSessions(downloaderId: string, keyThumbprint?: string): Promise<void>
}

export interface StreamPieceWait {
  downloadId: string
  readerId?: string
  fileIdx: number
  offset: number
  piece: number
  timeoutMs: number
}

export type StreamPieceWaitResult = 'stored' | 'timeout' | 'offline' | 'released'

export interface Acquisition {
  downloadsRepo: DownloadsRepo
  downloadUploadsRepo?: DownloadUploadsRepo
  downloadersRepo: DownloadersRepo
  downloaderHub?: DownloaderHubGateway
  downloaderGateways: Record<DownloaderKind, DownloaderGateway>
  nodeProofVerifier: NodeProofVerifier
  hostedUsageRepo?: HostedUsageRepo
  indexersRepo: IndexersRepo
  indexerChecksRepo?: IndexerChecksRepo
  indexerGateways: Record<IndexerKind, IndexerGateway>
  musicSourcesRepo: MusicSourcesRepo
  songAvailabilityRepo: SongAvailabilityRepo
  releaseSearchesRepo: ReleaseSearchesRepo
}

export interface MusicReleaseInput extends Omit<MusicLibraryRelease, 'id' | 'discNumber' | 'trackNumber'> {
  discNumber: number | null
  trackNumber: number | null
  metadataUpdatedAt?: string | null
}

export interface MusicTrackInput
  extends Omit<
    MusicLibraryTrack,
    | 'id'
    | 'position'
    | 'addedAt'
    | 'downloadStatus'
    | 'downloadReason'
    | 'downloadProviderCode'
    | 'downloadCheckedAt'
    | 'request'
    | 'release'
    | 'identity'
    | 'held'
  > {
  release: MusicReleaseInput | null
  addedAt?: string | null
}

export type MusicAvailabilityProviderDetails = Record<string, string | number | boolean | null>

export interface ImportedMusicPlaylist {
  externalId: string
  title: string
  description: string | null
  coverUrl: string | null
  ownerName: string | null
  trackCount: number
  remoteUpdatedAt: string | null
}

export interface ImportedMusicTrack extends MusicTrackInput {}

export interface ImportedMusicRelease {
  externalId: string
  title: string
  artists: string[]
  releaseDate: string | null
  releaseType: MusicReleaseKind
  providerReleaseType: string | null
  coverUrl: string | null
}

export interface ConnectedMusicAccount {
  externalAccountId: string
  displayName: string
  avatarUrl: string | null
}

export interface ConnectorAuthStartInput {
  method: string
  input: Record<string, string>
}

export interface ConnectorAuthContinueInput {
  action: string
  input: Record<string, string>
}

export type ConnectorAuthTransition =
  | {
      status: 'pending'
      state: unknown
      challenge: ConnectorAuthChallenge
    }
  | {
      status: 'connected'
      credentials: unknown
      account: ConnectedMusicAccount
    }
  | {
      status: 'expired' | 'failed'
    }

export interface MusicPlatformAuth {
  modes: readonly ConnectorAuthMode[]
  start(input: ConnectorAuthStartInput): Promise<ConnectorAuthTransition>
  continue(state: unknown, input: ConnectorAuthContinueInput): Promise<ConnectorAuthTransition>
}

export type MusicPlatformCapability = 'profiles' | 'download'

export type MusicPlatformProfile = ConnectedMusicAccount

export interface MusicPlatformSession {
  findProfile(input: string): Promise<MusicPlatformProfile[]>
  listPlaylists(profileId: string): Promise<ImportedMusicPlaylist[]>
  listTracks(playlistId: string): Promise<ImportedMusicTrack[]>
  getReleases(releaseIds: string[]): Promise<ImportedMusicRelease[]>
  account(): Promise<MusicPlatformProfile | null>
  membershipExpired?(): Promise<boolean>
  checkTrackAvailability(trackIds: string[]): Promise<MusicTrackAvailabilityCheckResult>
  resolve(input: {
    trackId: string
    quality: MusicDownloadQuality
    durationMs?: number | null
  }): Promise<ResolvedMusicResource>
}

export interface MusicPlatformConnection {
  proxy: MusicProxy | null
}

export interface MusicPlatform {
  id: string
  capabilities: readonly MusicPlatformCapability[]
  accountAuth?: MusicPlatformAuth
  acceptsProxy?: boolean
  open(account: unknown | null, connection?: MusicPlatformConnection): MusicPlatformSession
}

export interface MusicTrackAvailabilityCheckResult {
  results: Map<string, MusicTrackAvailabilityResult>
  interrupted: MusicAvailabilityInterruption | null
}

export interface MusicTrackAvailabilityResult {
  status: MusicDownloadStatus
  reason: MusicAvailabilityReason | null
  providerCode: string | null
  providerDetails: MusicAvailabilityProviderDetails
}

export interface MusicAvailabilityInterruption {
  reason: Extract<
    MusicAvailabilityReason,
    'authentication_required' | 'risk_control' | 'rate_limited' | 'provider_error'
  >
  providerCode: string | null
  message: string
}

export function isMusicSourceBusy(error: unknown): boolean {
  if (!(error instanceof MusicResourceUnavailableError)) return false
  const { reason } = error.availability
  return reason === 'risk_control' || reason === 'rate_limited'
}

export interface ResolvedMusicResource {
  url: string
  headers: Record<string, string>
  quality: MusicDownloadQuality
  extension: string
  contentType: string | null
  contentLength: number | null
}

export interface DownloadSourceContentGateway {
  torrent(uri: string): Promise<Uint8Array<ArrayBuffer>>
}

export class MusicResourceUnavailableError extends Error {
  constructor(
    message: string,
    public readonly availability: MusicTrackAvailabilityResult = {
      status: 'unavailable',
      reason: 'provider_unavailable',
      providerCode: null,
      providerDetails: {},
    },
  ) {
    super(message)
    this.name = 'MusicResourceUnavailableError'
  }
}

export interface StreamBuffer {
  putPiece(downloadId: string, piece: number, body: ReadableStream<Uint8Array>, length: number): Promise<void>
  readPiece(
    downloadId: string,
    piece: number,
    slice: { offset: number; length: number },
  ): Promise<ReadableStream<Uint8Array> | null>
  hasPiece(downloadId: string, piece: number): Promise<boolean>
  deleteDownload(downloadId: string): Promise<void>
}

export interface WantedSong {
  songKey: string
  albumKey: string | null
  albumExternalIds?: MusicExternalId[]
  releaseMbid?: string | null
  originalTrack?: { platform: string; trackId: string }
  albumTitle?: string | null
  title: string
  artists: string[]
  lengthMs: number | null
  disambiguation: string | null
}

export interface DownloadActor {
  userId: string
  isAdmin: boolean
}

export interface DownloadRequestView {
  id: string
  kind: RequestKind
  mediaKey: string
  seasonNumber: number | null
  requestedByUserId: string
  requesterName: string
  display: { title: string; year: string | null; imageUrl: string | null }
}

export interface TaskRequests {
  listByDownloads(downloadIds: readonly string[]): Promise<DownloadRequestView[]>
  releaseGrade(kind: RequestKind, title: string): string | null
}

export type DownloadRefusal = 'forbidden' | 'season-mismatch' | 'not-fulfillable'

export class RequestRefusedDownloadError extends Error {
  constructor(
    readonly refusal: DownloadRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'RequestRefusedDownloadError'
  }
}
