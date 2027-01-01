import { ResourceUnavailableError } from '@server/kernel/errors'
import { APP_COMMIT, APP_VERSION, formatBuildVersion } from '@shared/version'
import { type JellyfinDeps, MemoryCache, TmdbClient } from '@tftt/airfin-core'
import { readConfig, readResourceConfig } from './config'
import { createDb } from './db/client'
import type { Env, RawEnv } from './env'
import {
  createBookAcquisitionKind,
  createMusicAcquisitionKind,
  createVideoAcquisitionKind,
  type DownloadReconciliationMessage,
  downloadArchived,
  downloadCompleted,
  downloaderConnected,
  downloadFailed,
  followLicense,
  forgetMember as forgetDownloadsMember,
  forgetRequester,
  lookedUpHashesTried,
  rememberRefusedRelease,
  savedFileRejected,
  type TitleCardRead,
} from './modules/acquisition'
import {
  createAcquisition,
  createStreamBuffer,
  downloadSourceContentGateway,
  expiredPauses,
  queuedHostedDownloads,
} from './modules/acquisition/wiring'
import { memberPurged, memberRemoved } from './modules/identity'
import { createCloudflareMailer, createIdentity } from './modules/identity/wiring'
import {
  createBookLibraryKind,
  createMusicLibraryKind,
  fileDownloadedFile,
  fileFiled,
  fileRemoved,
  type LibraryKindReads,
  songMerged,
  titleCard,
  videoLibraryKind,
} from './modules/library'
import {
  createJellyfinAuth,
  createJellyfinDisplayPath,
  createJellyfinLyrics,
  createJellyfinMusicGenres,
  createJellyfinPlayTargetFetch,
  createJellyfinStorageRegistry,
  createLibrary,
  createSubtitleProviders,
  dueSubtitleSearches,
  openAiCompatibleTranslator,
  unlinkedSubtitles,
} from './modules/library/wiring'
import {
  artworkAtSize,
  artworkSizeForWidth,
  getBook,
  metadataCooldownGate,
  readMusicAlbum,
  readMusicRecording,
  resolveSourceTarget,
} from './modules/metadata'
import { availableSubtitleSources, createMetadata, createMetadataTransport } from './modules/metadata/wiring'
import { type NotificationDeliveryMessage, notify } from './modules/notifications'
import { createNotifications, dueNotifications } from './modules/notifications/wiring'
import type { BackgroundTaskStep } from './modules/platform'
import {
  backgroundTaskFailed,
  createEvents,
  type EventSubscribers,
  type Events,
  type JobMessage,
  licenseSynced,
  on,
  type PlatformRouteDeps,
  readInstanceIdentity,
  reportHashOutcome,
  resolveRuntime,
  validateConnectorCredentialsSecret,
} from './modules/platform'
import {
  CLOUD_ORIGIN,
  createCloud,
  createGitHubReleases,
  createLiveHubGateway,
  createPlatform,
  createSiteSettingsRepo,
  signInstanceProof,
  stalledEvents,
} from './modules/platform/wiring'
import {
  announceRequestChanged,
  completeRequestOfFiledFile,
  completeRequestOfTransferredFile,
  createBookRequestKind,
  createMusicRequestKind,
  createVideoRequestKind,
  type MediaKinds,
  moveSongRequests,
  notifyDownloadFailed,
  type RequestFulfilmentMessage,
  reopenRequestOfRemovedFile,
  requestRemoved,
  requestWithdrawn,
  resumeRequestsWithoutDownloader,
  retryRefusedDownload,
  settleRequestForDownload,
  withdrawRequestsOfMember,
} from './modules/requests'
import { createRequests, dueRequests, withdrawnStillFetched } from './modules/requests/wiring'
import { forgetMember, moveSongRows, playlistRemoved } from './modules/shelf'
import { changedCatalog, createShelf, pendingArtwork } from './modules/shelf/wiring'
import { removeSavedFile } from './modules/storage'
import {
  createAliyunDriveOAuth,
  createAliyunDriveRelay,
  createGoogleDriveOAuth,
  createOneDriveOAuth,
  createStorage,
  createZpanOAuth,
} from './modules/storage/wiring'
import { moveSongFollows, removeSyncedPlaylist } from './modules/subscriptions'
import {
  createImportListFetcher,
  createSubscriptions,
  createTraktGateway,
  doubanLibraryImporter,
  dueSubscriptions,
  neteaseProfiles,
} from './modules/subscriptions/wiring'
import type { ViewsDeps } from './modules/views'
import { type TraceContext, traceCarrier } from './observability/trace'
import { createPlugins } from './plugins'

export type AppDeps = ViewsDeps & PlatformRouteDeps & { events: Events }

export function eventSubscribers(deps: AppDeps, credentialsSecret: () => string): EventSubscribers {
  return [
    on(licenseSynced, 'acquisition.follow-license', (synced) => followLicense(deps, synced)),
    on(backgroundTaskFailed, 'notifications.tell-background-task-failed', (failed) =>
      notify(deps, {
        event: 'background-task-failed',
        onceKey: `background-task-failed:${failed.runId}`,
        payload: { task: failed.taskId, steps: [...failed.steps] },
      }),
    ),
    on(
      downloadArchived,
      'library.file-downloaded-file',
      (file) => fileDownloadedFile(deps, credentialsSecret(), file),
      { readsMetadata: true },
    ),
    on(fileFiled, 'requests.complete-request-of-filed-file', (filed) => completeRequestOfFiledFile(deps, filed)),
    on(fileFiled, 'requests.complete-request-of-transferred-file', (filed) =>
      completeRequestOfTransferredFile(deps, filed),
    ),
    on(fileRemoved, 'requests.reopen-request-of-removed-file', (removed) => reopenRequestOfRemovedFile(deps, removed)),
    on(downloadCompleted, 'requests.settle-request', (download) => settleRequestForDownload(deps, download)),
    on(downloadFailed, 'acquisition.remember-refused-release', (download) => rememberRefusedRelease(deps, download)),
    on(downloadFailed, 'requests.notify-download-failed', (download) => notifyDownloadFailed(deps, download)),
    on(downloadFailed, 'requests.retry-refused-download', (download) => retryRefusedDownload(deps, download)),
    on(downloaderConnected, 'requests.resume-without-downloader', () => resumeRequestsWithoutDownloader(deps)),
    on(requestWithdrawn, 'acquisition.forget-requester', (withdrawn) => forgetRequester(deps, withdrawn)),
    on(requestWithdrawn, 'requests.announce-request-changed', () => announceRequestChanged(deps)),
    on(requestRemoved, 'requests.announce-request-changed', () => announceRequestChanged(deps)),
    on(memberRemoved, 'requests.withdraw-removed-member', (removed) => withdrawRequestsOfMember(deps, removed)),
    on(memberPurged, 'shelf.forget-member', (purged) => forgetMember(deps, purged)),
    on(playlistRemoved, 'subscriptions.forget-removed-playlist', (removed) =>
      removeSyncedPlaylist(deps, removed.listId),
    ),
    on(lookedUpHashesTried, 'platform.report-hash-outcome', ({ lookupId, drive, result, ...hashes }) =>
      reportHashOutcome(deps, { lookupId, drive, result, hashes }),
    ),
    on(savedFileRejected, 'storage.remove-rejected-file', (file) => removeSavedFile(deps, credentialsSecret(), file)),
    on(memberPurged, 'acquisition.forget-member', (purged) => forgetDownloadsMember(deps, purged)),
    on(songMerged, 'shelf.move-song-rows', (merged) => moveSongRows(deps, merged)),
    on(songMerged, 'requests.move-song-requests', (merged) => moveSongRequests(deps, merged)),
    on(songMerged, 'subscriptions.move-song-follows', (merged) => moveSongFollows(deps, merged)),
  ]
}

const mediaKindReads: LibraryKindReads & { titleCard: TitleCardRead } = {
  book: (deps, mediaKey) => getBook(deps, mediaKey),
  musicAlbum: readMusicAlbum,
  musicRecording: readMusicRecording,
  titleCard,
}

export function assembleMediaKinds(): MediaKinds {
  const videoAcquisition = createVideoAcquisitionKind(videoLibraryKind, mediaKindReads.titleCard)
  const video = {
    library: videoLibraryKind,
    acquisition: videoAcquisition,
    request: createVideoRequestKind(videoLibraryKind, videoAcquisition),
  }
  const musicLibrary = createMusicLibraryKind(mediaKindReads)
  const musicAcquisition = createMusicAcquisitionKind(musicLibrary)
  const music = {
    library: musicLibrary,
    acquisition: musicAcquisition,
    request: createMusicRequestKind(musicLibrary, musicAcquisition),
  }
  const bookLibrary = createBookLibraryKind(mediaKindReads)
  const bookAcquisition = createBookAcquisitionKind(bookLibrary)
  const book = {
    library: bookLibrary,
    acquisition: bookAcquisition,
    request: createBookRequestKind(bookLibrary, bookAcquisition),
  }
  const all = [video, music, book]
  return {
    video,
    music,
    book,
    library: all.map((kind) => kind.library),
    acquisition: all.map((kind) => kind.acquisition),
    request: all.map((kind) => kind.request),
  }
}

export async function resolveRuntimeEnv(env: RawEnv, requestOrigin?: string): Promise<Env> {
  const runtime = await resolveRuntime(
    { siteSettingsRepo: createSiteSettingsRepo(createDb(env)) },
    {
      instanceSecret: env.CRYPTO_SECRET?.trim() || undefined,
      siteOrigin: env.PUBLIC_APP_ORIGIN?.trim() || undefined,
    },
    requestOrigin,
  )
  return {
    ...env,
    authSecret: runtime.authSecret,
    connectorCredentialsSecret: runtime.connectorCredentialsSecret,
    downloadResourceRefSecret: runtime.downloadResourceRefSecret,
    PUBLIC_APP_ORIGIN: runtime.siteOrigin,
    siteOriginSource: runtime.siteOriginSource,
    settings: runtime.settings,
  }
}

export function createDeps(env: Env, trace?: TraceContext, defer?: AppDeps['defer']): AppDeps {
  const db = createDb(env)
  const config = readConfig(env)
  const cloudOrigin = config.cloudOrigin ?? CLOUD_ORIGIN
  const live = env.LIVE_HUB ? createLiveHubGateway(env.LIVE_HUB) : undefined
  const platform = createPlatform(
    db,
    () => storageCredentialsSecret(env),
    {
      async send(jobId, delaySeconds) {
        const message: JobMessage = { type: 'job', jobId, ...traceCarrier(trace) }
        await env.JOBS.send(message, delaySeconds ? { delaySeconds } : undefined)
      },
    },
    live,
    createGitHubReleases(env.UPSTREAM_API_URL),
    env.LICENSE_RULES_KEY?.trim(),
  )
  const { siteSettings, secretSealer } = platform
  const metadataTransport = createMetadataTransport(
    metadataWiring(config, () => readInstanceIdentity({ siteSettings })),
  )
  const mailer =
    env.EMAIL && env.settings.mailFrom ? createCloudflareMailer(env.EMAIL, env.settings.mailFrom) : undefined
  const acquisition = createAcquisition(db, secretSealer, env.DOWNLOADER_HUB, live)
  const plugins = createPlugins()
  const library = createLibrary(db, plugins, {
    get: (storageId) => createJellyfinStorageRegistry(deps, () => storageCredentialsSecret(env)).get(storageId),
  })
  const shelf = createShelf(db, library, metadataTransport.fetch, plugins, {
    images: env.IMAGES,
    origin: env.PUBLIC_APP_ORIGIN,
  })
  const { requestsRepo } = createRequests(db, library.libraryCatalog, live)
  const subscriptions = createSubscriptions(db)
  const deps: AppDeps = {
    ...platform,
    ...createIdentity(db, config, mailer, live),
    ...createMetadata(db, platform, metadataTransport, { cacheListing: config.metadataListingCache !== false }),
    ...acquisition,
    downloadSourceContent: downloadSourceContentGateway,
    defer,
    requestsRepo,
    mediaKinds: assembleMediaKinds(),
    requestFulfilmentQueue: {
      async enqueue(input, delaySeconds) {
        const message: RequestFulfilmentMessage = { type: 'request_fulfilment', ...input, ...traceCarrier(trace) }
        await env.JOBS.send(message, delaySeconds ? { delaySeconds } : undefined)
      },
    },
    downloadReconciliationQueue: {
      async enqueue(input, delaySeconds) {
        const message: DownloadReconciliationMessage = {
          type: 'download_reconciliation',
          ...input,
          ...traceCarrier(trace),
        }
        await env.JOBS.send(message, delaySeconds ? { delaySeconds } : undefined)
      },
    },
    licensing: {
      cloud: createCloud(cloudOrigin),
      instanceUrl: config.appOrigin,
      version: formatBuildVersion(APP_VERSION, APP_COMMIT),
    },
    ...library,
    ...shelf,
    subtitleProviders: createSubtitleProviders(),
    subtitleTranslator: openAiCompatibleTranslator,
    ...createStorage(db, secretSealer, env.DRIVE_RELAY),
    zpanOAuth: createZpanOAuth(),
    googleDriveOAuth: createGoogleDriveOAuth(),
    oneDriveOAuth: createOneDriveOAuth(),
    aliyunDriveOAuth: createAliyunDriveOAuth(),
    aliyunDriveRelay: createAliyunDriveRelay(),
    streamBuffer: env.STREAM_BUFFER ? createStreamBuffer(env.STREAM_BUFFER) : undefined,
    ...subscriptions,
    libraryImporters: { douban: doubanLibraryImporter },
    importListFetcher: createImportListFetcher(),
    trakt: env.settings.trakt ? createTraktGateway(env.settings.trakt) : undefined,
    musicProfileSources: new Map([['netease', neteaseProfiles]]),
    ...createNotifications(db, mailer, {
      async enqueue(deliveryId, delaySeconds) {
        const message: NotificationDeliveryMessage = {
          type: 'notification_delivery',
          deliveryId,
          ...traceCarrier(trace),
        }
        await env.JOBS.send(message, delaySeconds ? { delaySeconds } : undefined)
      },
    }),
    events: createEvents(
      platform,
      () => eventSubscribers(deps, () => storageCredentialsSecret(env)),
      Date.now,
      metadataCooldownGate(platform),
    ),
  }
  return deps
}

function metadataWiring(
  config: ReturnType<typeof readConfig>,
  registration: Parameters<typeof createMetadataTransport>[0]['registration'],
) {
  return {
    origin: config.metadataOrigin,
    registration,
    signProof: signInstanceProof,
    cacheListing: config.metadataListingCache !== false,
  }
}

export function storageCredentialsSecret(env: Env): string {
  const secret = env.connectorCredentialsSecret?.trim() ?? ''
  validateConnectorCredentialsSecret(secret)
  return secret
}

export async function createJellyfinDeps(env: Env): Promise<JellyfinDeps> {
  const deps = createDeps(env)
  const db = createDb(env)
  const cache = new MemoryCache()
  const metadata = createMetadataTransport(metadataWiring(readConfig(env), () => readInstanceIdentity(deps)))
  return {
    db,
    auth: createJellyfinAuth(deps),
    storage: createJellyfinStorageRegistry(deps, () => storageCredentialsSecret(env)),
    cache,
    tmdb: await jellyfinTmdbClient(deps, cache, metadata.fetch),
    server: { id: await jellyfinServerId(env), name: 'Airtrove', language: 'zh-CN' },
    plugins: createPlugins(),
    artworkUrl: (url, width) => {
      const size = artworkSizeForWidth(width)
      return size === null ? url : artworkAtSize(url, size)
    },
    musicGenres: () => createJellyfinMusicGenres(deps, readResourceConfig(env).appOrigin),
    lyrics: createJellyfinLyrics(deps, storageCredentialsSecret(env)),
    fetchPlayTarget: createJellyfinPlayTargetFetch(deps),
    displayPath: createJellyfinDisplayPath(deps),
  }
}

async function jellyfinTmdbClient(
  deps: ReturnType<typeof createDeps>,
  cache: MemoryCache,
  fetchFn: typeof fetch,
): Promise<TmdbClient> {
  try {
    const source = await resolveSourceTarget(deps, 'tmdb')
    return new TmdbClient({
      apiKey: source.auth?.apiKey,
      baseUrl: source.baseUrl,
      language: source.language,
      cache,
      fetchFn,
    })
  } catch (error) {
    if (error instanceof ResourceUnavailableError) return new TmdbClient({ cache })
    throw error
  }
}

async function jellyfinServerId(env: Env): Promise<string> {
  const { appOrigin } = readResourceConfig(env)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(appOrigin)))
  return [...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function frequentIdleSteps(env: Pick<RawEnv, 'DB'>, pauseLimitMinutes: number) {
  return async (now: number) => {
    const db = createDb(env)
    const [
      requests,
      withdrawn,
      unlinked,
      videos,
      subscriptions,
      notifications,
      events,
      paused,
      queued,
      artwork,
      catalog,
    ] = await db.batch([
      dueRequests(db, now),
      withdrawnStillFetched(db).limit(1),
      unlinkedSubtitles(db).limit(1),
      dueSubtitleSearches(db, now, availableSubtitleSources(db, now)),
      dueSubscriptions(db, now),
      dueNotifications(db, now),
      stalledEvents(db, now),
      expiredPauses(db, now, pauseLimitMinutes),
      queuedHostedDownloads(db),
      pendingArtwork(db, now),
      changedCatalog(db),
    ])
    const idle = new Set<BackgroundTaskStep>()
    if (!requests.length && !withdrawn.length) idle.add('fulfil-requests')
    if (!unlinked.length && !videos.length) idle.add('search-subtitles')
    if (!subscriptions.length) idle.add('check-subscriptions')
    if (!notifications.length) idle.add('deliver-notifications')
    if (!events.length) idle.add('recover-event-deliveries')
    if (!paused.length) idle.add('cancel-paused-downloads')
    if (!queued.length) idle.add('reroute-downloads')
    if (!artwork.length) idle.add('backfill-music-artwork')
    if (!catalog.length) idle.add('rebuild-collections')
    return idle
  }
}
