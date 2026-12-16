import { readEpisode } from '@server/kernel/domain/media-file'
import type { FailureStreaks } from '@server/modules/acquisition'
import { storageUsage } from '@server/modules/library'
import {
  HEALTH_FAILURE_THRESHOLD,
  type NotificationPayload,
  notify,
  STORAGE_NEARLY_FULL_RATIO,
} from '@server/modules/notifications'
import type { RequestRecord } from '../ports'
import type { Deps } from './deps'

export async function checkInstanceHealth(deps: Deps, credentialsSecret: string, now = Date.now()): Promise<void> {
  if (!deps.notificationsRepo) return
  const checks: HealthCheck[] = []

  for (const indexer of await deps.indexersRepo.listEnabled()) {
    checks.push({
      streaks: deps.indexersRepo,
      id: indexer.id,
      ok: indexer.healthStatus !== 'offline',
      subject: { kind: 'indexer', name: indexer.description?.trim() || indexer.kind },
    })
  }
  const hub = deps.downloaderHub
  if (hub) {
    for (const downloader of await deps.downloadersRepo.listEnabled()) {
      if (!downloader.node?.lastSeenAt || downloader.attachment) continue
      const online = await hub
        .getStatus(downloader.id)
        .then((status) => status.online)
        .catch(() => false)
      checks.push({
        streaks: deps.downloadersRepo,
        id: downloader.id,
        ok: online,
        subject: { kind: 'node', name: downloader.description?.trim() || downloader.node.nodeName || downloader.id },
      })
    }
  }
  const storagesRepo = deps.storagesRepo
  if (storagesRepo) {
    const [usage, storages] = await Promise.all([storageUsage(deps, credentialsSecret), storagesRepo.listEnabled()])
    for (const report of usage.storages) {
      if (!report.totalBytes || report.usedBytes === null) continue
      const ratio = report.usedBytes / report.totalBytes
      const name = storages.find((storage) => storage.id === report.storageId)?.name ?? report.storageId
      checks.push({
        streaks: storagesRepo,
        id: report.storageId,
        ok: ratio < STORAGE_NEARLY_FULL_RATIO,
        subject: { kind: 'storage', name, percent: Math.round(ratio * 100) },
      })
    }
  }

  for (const check of checks) {
    const streak = await check.streaks.recordHealthCheck(check.id, check.ok)
    if (check.ok || !streak || streak.alerted || streak.failures < HEALTH_FAILURE_THRESHOLD) continue
    await notify(deps, { event: 'health', payload: { subject: check.subject } }, now)
    await check.streaks.markFailureAlerted(check.id)
  }
}

interface HealthCheck {
  streaks: FailureStreaks
  id: string
  ok: boolean
  subject: NotificationPayload['subject']
}

function requestPayload(request: RequestRecord): NotificationPayload {
  return { title: request.display.title || undefined, year: request.display.year, seasonNumber: request.seasonNumber }
}

export async function notifyRequest(
  deps: Deps,
  event: 'request-pending' | 'request-approved' | 'request-rejected' | 'fulfilment-failed',
  request: RequestRecord,
): Promise<void> {
  await notify(deps, {
    event,
    requesterId: request.requestedByUserId,
    payload: {
      ...requestPayload(request),
      requester: request.requesterName,
      reason: event === 'request-rejected' ? request.rejectionReason : undefined,
    },
  })
}

export async function notifyRequestCompleted(deps: Deps, request: RequestRecord): Promise<void> {
  await notify(deps, {
    event: 'request-completed',
    requesterId: request.requestedByUserId,
    payload: requestPayload(request),
  })
}

export async function notifyRequestEpisode(
  deps: Deps,
  request: RequestRecord,
  releaseTitle: string | null,
): Promise<void> {
  if (!deps.notificationsRepo || request.seasonNumber === null) return
  const episode = readEpisode(releaseTitle ?? '')?.episodeNumber
  if (!episode) return
  await notify(deps, {
    event: 'new-episode',
    requesterId: request.requestedByUserId,
    groupKey: `new-episode:${request.id}`,
    payload: { ...requestPayload(request), episodes: [episode] },
  })
}

export async function notifyDownloadFailed(
  deps: Deps,
  download: { downloadId: string; requestId: string | null; title: string; error: string | null },
): Promise<void> {
  if (!deps.notificationsRepo) return
  try {
    const request = download.requestId ? await deps.requestsRepo.get(download.requestId) : null
    await notify(deps, {
      event: 'download-failed',
      requesterId: request?.requestedByUserId ?? null,
      onceKey: `download-failed:${download.downloadId}`,
      payload: {
        ...(request ? requestPayload(request) : { title: download.title }),
        reason: download.error,
      },
    })
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'notification.enqueue.failed',
        notification: 'download-failed',
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      }),
    )
  }
}
