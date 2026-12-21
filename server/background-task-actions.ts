import {
  cancelLongPausedDownloads,
  probeEnabledIndexers,
  recoverDownloadReconciliations,
  refileUnfiledUploads,
  rerouteQueuedDownloads,
  sealStoredCredentials,
  sealStoredSharePasscodes,
} from '@server/modules/acquisition'
import {
  backfillAudioRuntimes,
  joinSongsLeftByMovedFiles,
  refreshLibraryMetadata,
  retryUnidentifiedFiles,
} from '@server/modules/library'
import { deliverDueNotifications, purgeInbox } from '@server/modules/notifications'
import type { BackgroundTaskMode, BackgroundTaskStep } from '@server/modules/platform'
import { checkInstanceHealth, fulfilDueRequests, retellWithdrawals } from '@server/modules/requests'
import { checkSubscriptions, syncDueImportLists, syncEnabledConnectors } from '@server/modules/subscriptions'
import { RECORDED_JOB_KINDS } from '@shared/jobs'
import { type AppDeps, createDeps, storageCredentialsSecret } from './composition'
import type { Env } from './env'
import { purgeRemovedMembers } from './modules/identity'
import { searchSubtitles } from './modules/library'
import { recoverJobs, syncLicense } from './modules/platform'
import { backfillMusicArtwork, reconcileCollections, refreshPlaylistCovers } from './modules/shelf'
import { refreshAliyunDriveSessions, refreshZpanSessions } from './modules/storage'
import { sweepUnneededWorks } from './modules/views'
import type { TraceContext } from './observability/trace'

const JOB_HISTORY_MS = 14 * 24 * 60 * 60 * 1000

type ActionContext = { deps: AppDeps; env: Env; storageSecret: () => string; mode: BackgroundTaskMode }

const actions: Record<BackgroundTaskStep, (context: ActionContext) => Promise<unknown>> = {
  'probe-indexers': ({ deps }) => probeEnabledIndexers(deps),
  'fulfil-requests': async ({ deps, env }) => {
    await fulfilDueRequests(deps, env)
    await retellWithdrawals(deps)
  },
  'rebuild-collections': ({ deps, mode }) => reconcileCollections(deps, { onlyWhenChanged: mode === 'frequent' }),
  'search-subtitles': ({ deps, storageSecret }) => searchSubtitles(deps, storageSecret()),
  'check-instance-health': ({ deps, storageSecret }) => checkInstanceHealth(deps, storageSecret()),
  'deliver-notifications': ({ deps }) => deliverDueNotifications(deps),
  'recover-event-deliveries': ({ deps }) => recoverJobs(deps, 'event_delivery'),
  'cancel-paused-downloads': ({ deps, env }) => cancelLongPausedDownloads(deps, env),
  'reroute-downloads': ({ deps, env }) => rerouteQueuedDownloads(deps, env),
  'check-subscriptions': async ({ deps, env }) => {
    await checkSubscriptions(deps, env)
    await syncDueImportLists(deps)
  },
  'purge-removed-members': ({ deps }) => purgeRemovedMembers(deps, Date.now()),
  'recover-subscription-checks': ({ deps }) => recoverJobs(deps, 'subscription_check'),
  'sync-connectors': ({ deps, env }) => syncEnabledConnectors(deps, env),
  'recover-download-reconciliations': ({ deps }) => recoverDownloadReconciliations(deps),
  'seal-acquisition-credentials': ({ deps }) => sealStoredCredentials(deps),
  'seal-share-passcodes': ({ deps }) => sealStoredSharePasscodes(deps),
  'purge-expired-release-searches': ({ deps }) => deps.releaseSearchesRepo.purgeExpired(Date.now(), 1_000),
  'purge-finished-jobs': ({ deps }) =>
    deps.jobsRepo.purgeFinished(
      ['background_task', 'subscription_check', 'event_delivery', ...RECORDED_JOB_KINDS],
      Date.now() - JOB_HISTORY_MS,
    ),
  'purge-expired-leases': ({ deps }) => deps.leases.purgeExpired(Date.now()),
  'purge-inbox': ({ deps }) => purgeInbox(deps),
  'backfill-library-files': ({ deps }) => refileUnfiledUploads(deps),
  'backfill-music-artwork': ({ deps }) => backfillMusicArtwork(deps),
  'refresh-playlist-covers': ({ deps }) => refreshPlaylistCovers(deps),
  'backfill-audio-runtimes': ({ deps }) => backfillAudioRuntimes(deps),
  'join-moved-songs': ({ deps }) => joinSongsLeftByMovedFiles(deps),
  'recover-storage-scans': ({ deps }) => recoverJobs(deps, 'storage_scan'),
  'retry-unidentified-files': ({ deps, storageSecret }) => retryUnidentifiedFiles(deps, storageSecret()),
  'refresh-zpan-sessions': ({ deps, storageSecret }) => refreshZpanSessions(deps, storageSecret()),
  'refresh-aliyundrive-sessions': ({ deps, storageSecret }) => refreshAliyunDriveSessions(deps, storageSecret()),
  'refresh-library-metadata': async ({ deps, storageSecret }) => {
    const refreshed = await refreshLibraryMetadata(deps, storageSecret())
    await sweepUnneededWorks(deps)
    return refreshed
  },
  'sync-license': ({ deps }) => syncLicense(deps),
}

export function backgroundTaskAction(env: Env) {
  return (step: BackgroundTaskStep, mode: BackgroundTaskMode, trace: TraceContext) =>
    actions[step]({ deps: createDeps(env, trace), env, storageSecret: () => storageCredentialsSecret(env), mode })
}
