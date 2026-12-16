export type { DownloadStatus } from '../../../shared/downloads'
export type { FailureStreaks } from '../../kernel/health'
export {
  availabilityState,
  compareFileQuality,
  downloadEpisodes,
  downloadHoldsSeason,
  downloadProgress,
  IN_FLIGHT_DOWNLOAD_STATUSES,
  isStreamableNow,
  mayOpenDownload,
  type TorrentFile,
  type Viewer,
} from './domain/availability'
export type { DownloadRecord } from './domain/download'
export type { StreamFile, StreamLayout } from './domain/download-stream'
export { credentialsSecret, respondWithStream, streamError, viewer } from './http/download-streams'
export { createdDownload, downloadProblem, publicDownloadError } from './http/downloads'
export { localDownloadRepresentation } from './http/local-downloads'
export {
  downloaderRoutes,
  downloadRoutes,
  downloadStreamRoutes,
  downloadUploadRoutes,
  indexerRoutes,
  musicSourceRoutes,
  publicDownloaderSessionRoutes,
  publicLocalDownloadRoutes,
  publicMusicDownloadRoutes,
  streamPieceRoutes,
  torrentRoutes,
} from './http/routes'
export {
  type AgentTaskAssignment,
  type DownloadActor,
  type DownloaderHubStatus,
  type DownloaderNodePresence,
  type FulfilmentSearchOutcome,
  type ImportedMusicRelease,
  type ImportedMusicTrack,
  IndexerNotConfiguredError,
  IndexerSearchError,
  isMusicSourceBusy,
  type MusicPlatform,
  type MusicPlatformSession,
  RequestRefusedDownloadError,
  type SongAvailability,
  type SongAvailabilityRepo,
  type StreamPieceWait,
  type StreamPieceWaitResult,
  type TaskRequests,
  type WantedSong,
} from './ports'
export {
  claimHostedTask,
  ON_NODE_STATUSES,
  requeueNodeDownloads,
  taskAssignment,
  withdrawHostedDownload,
} from './usecases/agent-dispatch'
export { sealStoredCredentials } from './usecases/credential-sealing'
export type { Deps as AcquisitionDeps } from './usecases/deps'
export {
  downloadArchived,
  downloadCompleted,
  downloadFailed,
  downloadFailedOf,
  sourceSongFilingKey,
} from './usecases/download-events'
export { resolveTorrentResourceRef } from './usecases/download-resource-ref'
export { rerouteQueuedDownloads } from './usecases/download-routing'
export {
  type DownloadStream,
  DownloadStreamError,
  HTTP_RELEASE_REF_PREFIX,
  listStreamableFiles,
  openDownloadStream,
  STREAM_READAHEAD_BYTES,
  type StreamTiming,
  startStreamingDownload,
} from './usecases/download-streams'
export { retrySourceSongFiling, stopSourceSongFiling } from './usecases/download-uploads'
export { countedDownloadNodes, followLicense, ManagedDownloaderError, recordNodePresence } from './usecases/downloaders'
export {
  cancelDownload,
  cancelDownloadsOfRequest,
  cancelLongPausedDownloads,
  createDownload,
  type DownloadReconciliationMessage,
  forgetMember,
  forgetRequester,
  processDownloadReconciliation,
  recoverDownloadReconciliations,
  resumeDownload,
  suspendDownload,
} from './usecases/downloads'
export { meterHostedTraffic } from './usecases/hosted-usage'
export { countedIndexers, probeEnabledIndexers, searchIndexersInPriority } from './usecases/indexers'
export { createBookAcquisitionKind } from './usecases/kinds/book'
export type { AcquisitionKind, AcquisitionKindDeps, SearchPlan, TitleCardRead } from './usecases/kinds/kind'
export { createMusicAcquisitionKind, songSearchPlan } from './usecases/kinds/music'
export { createVideoAcquisitionKind, type VideoAcquisitionKind } from './usecases/kinds/video'
export { resetLiveEventThrottle } from './usecases/live-events'
export { prepareIndexDownload } from './usecases/local-downloads'
export {
  getMusicPlatform,
  musicPlatformCanDownload,
  musicPlatformConnectorDefinition,
} from './usecases/music-platforms'
export {
  migrateMusicSources,
  moveSongAvailability,
  openPublicMusicSession,
  refreshMusicSourceAvailability,
  toMusicSourceSummary,
} from './usecases/music-sources'
export { getNodeTask, listNodeTasks } from './usecases/node-tasks'
export { startSongFromSources } from './usecases/song-sources'
export { refileUnfiledUploads } from './usecases/unfiled-uploads'
