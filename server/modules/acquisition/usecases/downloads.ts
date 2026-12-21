import type { Env } from '@server/env'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import {
  DownloadNotTerminalError,
  IdempotencyConflictError,
  ResourceConflictError,
  ResourceNotFoundError,
  StaleWriteError,
} from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import { getDownloadResourceDirectory, parseDownloadResourceType } from '@shared/download-metadata'
import { type DownloadWorkLabel, HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { newDownloadRecord } from '../domain/download'
import {
  type DownloadActor,
  type DownloadRecord,
  type DownloadStatus,
  DownloadSubmissionRejectedError,
  DownloadSubmissionUnknownError,
} from '../ports'
import { dispatchToHub, resumeHostedDownload, startDownloadTask, withdrawHostedDownload } from './agent-dispatch'
import type { Deps } from './deps'
import { downloadFailedOf } from './download-events'
import { resolveTorrentResourceRef } from './download-resource-ref'
import { NoDownloaderOnlineError, pickAutomaticDownloader, rerouteQueuedDownloads } from './download-routing'
import { releaseDownloadStream } from './download-streams'
import { resolveDownloadSource } from './downloaders'
import { assertStorageHasRoom, pickTargetStorage } from './storage-routing'

export interface CreateDownloadRequest {
  resourceRef: string
  downloaderId?: string
  storageId?: string
  requestId?: string
  forUserId?: string
  work?: DownloadWorkLabel
}

export interface DownloadReconciliationMessage {
  type: 'download_reconciliation'
  userId: string
  downloadId: string
  traceparent?: string
}

const AGENT_STORAGE_REQUIRED = 'An enabled storage is required for agent downloads.'

export async function createDownload(
  deps: Deps,
  env: Env,
  actor: DownloadActor,
  idempotencyKey: string,
  input: CreateDownloadRequest,
): Promise<DownloadRecord> {
  const userId = actor.userId
  const { forUserId, ...asked } = input
  const requestHash = await hashSecret(JSON.stringify(asked))
  const existing = await deps.downloadsRepo.findByIdempotency(userId, idempotencyKey)
  if (existing) {
    if (existing.requestHash !== requestHash) throw new IdempotencyConflictError()
    if (existing.status === 'submissionUnknown') return recoverDownloadSubmission(deps, env, existing)
    return existing
  }
  const downloader = input.downloaderId
    ? await deps.downloadersRepo.getEnabled(input.downloaderId)
    : await automaticDownloader(deps, env)
  if (!downloader) throw new ResourceNotFoundError('Downloader not found.')
  const release = input.resourceRef.startsWith('torrent-ref:')
    ? await resolveTorrentResourceRef(env.downloadResourceRefSecret, userId, input.resourceRef)
    : null
  if (!release) throw new ResourceConflictError('The resourceRef type is unsupported.')
  const resourceType = parseDownloadResourceType(release.category)
  const storage = await pickTargetStorage(deps, env, resourceType, input.storageId)
  if (!storage) throw new ResourceConflictError(AGENT_STORAGE_REQUIRED)
  await assertStorageHasRoom(deps, env, storage, release.size)
  const targetStorageId = storage.id
  const unresolvedSpec = {
    sourceType: release.sourceType,
    uri: release.uri,
    title: release.title,
    category: release.category,
    tags: downloadTags(release.tags),
  }
  const resolvedInput = {
    ...unresolvedSpec,
    ...(await resolveDownloadSource(deps, unresolvedSpec).catch((error: unknown) => {
      if (error instanceof DownloadSubmissionRejectedError)
        throw new ResourceConflictError(error.message, { cause: error })
      throw error
    })),
  }
  const spec = {
    sourceType: resolvedInput.sourceType,
    uri: resolvedInput.uri,
    title: resolvedInput.title,
    category: resolvedInput.category,
    tags: resolvedInput.tags,
    targetFolder: getDownloadResourceDirectory(resolvedInput.category, storage.options?.directories) ?? '',
    ...(input.work && { work: input.work }),
    ...(release.size !== null ? { sizeBytes: release.size } : {}),
  }
  if (!deps.downloaderGateways[downloader.kind].supportedSourceTypes.includes(spec.sourceType)) {
    throw new ResourceConflictError('The selected downloader does not support this resource.')
  }
  const record = newDownloadRecord({
    userId,
    idempotencyKey,
    requestHash,
    resourceRef: input.resourceRef,
    resourceKey: release.mediaKey ?? '',
    downloaderId: downloader.id,
    storageId: targetStorageId,
    infoHash: null,
    spec,
    isAutoRouted: input.downloaderId === undefined,
    requestId: input.requestId ?? null,
    forUserId: input.requestId ? (forUserId ?? null) : null,
  })
  if (!(await deps.downloadsRepo.create(record))) {
    const raced = await deps.downloadsRepo.findByIdempotency(userId, idempotencyKey)
    if (!raced || raced.requestHash !== requestHash) throw new IdempotencyConflictError()
    return raced
  }
  const submitted = await submitDownloadRecord(deps, env, record)
  if (submitted.status !== 'queued') return submitted
  const [moved] = await rerouteQueuedDownloads(deps, env, submitted.id)
  return moved ?? submitted
}

async function automaticDownloader(deps: Deps, env: Env) {
  try {
    return await pickAutomaticDownloader(deps, env.settings.downloaderOrder)
  } catch (error) {
    if (error instanceof NoDownloaderOnlineError) {
      throw new ResourceConflictError('No download node is online to take this download.')
    }
    throw error
  }
}

export async function forgetRequester(deps: Deps, withdrawn: { requestId: string }): Promise<void> {
  await deps.downloadsRepo.forgetRequester(withdrawn.requestId)
}

export async function forgetMember(deps: Pick<Deps, 'downloadsRepo'>, removed: { userId: string }): Promise<void> {
  await deps.downloadsRepo.forgetMember(removed.userId)
}

export async function retryDownload(
  deps: Deps,
  env: Env,
  userId: string,
  id: string,
  input: { downloaderId?: string } = {},
): Promise<DownloadRecord> {
  const current = await ownedDownload(deps, userId, id)
  if (current.status !== 'failed' && current.status !== 'canceled') {
    throw new ResourceConflictError('Only a failed or canceled download can be retried.')
  }
  const downloaderId = input.downloaderId ?? current.downloaderId
  if (!(await deps.downloadersRepo.getEnabled(downloaderId))) {
    throw new ResourceConflictError(
      input.downloaderId ? 'The downloader is not available.' : 'The download’s downloader is no longer available.',
    )
  }
  const storage = current.storageId ? await deps.storagesRepo?.getEnabled(current.storageId) : null
  if (current.storageId && !storage) throw new ResourceConflictError(AGENT_STORAGE_REQUIRED)
  if (storage) {
    await assertStorageHasRoom(deps, env, storage, current.totalBytes ?? current.spec.sizeBytes ?? null)
  }
  const retryId = generateUuidV7()
  const record = newDownloadRecord({
    ...current,
    id: retryId,
    downloaderId,
    idempotencyKey: `${current.idempotencyKey}:retry:${retryId}`,
    infoHash: null,
    forUserId: current.forUserId,
    isAutoRouted: input.downloaderId ? false : current.isAutoRouted,
  })
  if (!(await deps.downloadsRepo.create(record))) throw new StaleWriteError()
  await deps.downloadsRepo.delete(userId, current.id, current.updatedAt)
  return submitDownloadRecord(deps, env, record)
}

async function submitDownloadRecord(deps: Deps, env: Env, record: DownloadRecord): Promise<DownloadRecord> {
  const userId = record.userId
  try {
    return await startDownloadTask(deps, env, record)
  } catch (error) {
    if (error instanceof DownloadSubmissionUnknownError || !(error instanceof DownloadSubmissionRejectedError)) {
      const unknown = await markSubmissionUnknown(deps, record, error)
      await deps.downloadReconciliationQueue?.enqueue({ userId, downloadId: record.id }, 30)
      return unknown
    }
    const message = 'The downloader rejected the download submission.'
    const failed = await deps.downloadsRepo.update(userId, record.id, record.updatedAt, {
      status: 'failed',
      error: error instanceof Error ? error.message : message,
      completedAt: new Date().toISOString(),
    })
    if (failed) await deps.events.publish(downloadFailedOf(failed))
    if (error instanceof DownloadSubmissionRejectedError) throw new ResourceConflictError(message, { cause: error })
    throw error
  }
}

export function listDownloads(deps: Deps, userId: string, input: Parameters<Deps['downloadsRepo']['list']>[1]) {
  return deps.downloadsRepo.list(userId, input)
}

export function downloadOverview(deps: Deps, userId: string) {
  return deps.downloadsRepo.overview(userId)
}

export function getDownload(deps: Deps, userId: string, id: string) {
  return deps.downloadsRepo.get(userId, id)
}

export async function processDownloadReconciliation(
  deps: Deps,
  env: Env,
  message: DownloadReconciliationMessage,
): Promise<number | null> {
  const current = await deps.downloadsRepo.get(message.userId, message.downloadId)
  if (!current || isTerminal(current.status)) return null
  if (['submitting', 'submissionUnknown'].includes(current.status)) {
    await recoverDownloadSubmission(deps, env, current)
  }
  return null
}

async function markSubmissionUnknown(deps: Deps, record: DownloadRecord, cause?: unknown): Promise<DownloadRecord> {
  const updated = await deps.downloadsRepo.update(record.userId, record.id, record.updatedAt, {
    status: 'submissionUnknown',
    error:
      cause instanceof Error
        ? cause.message
        : 'The downloader may have accepted this task; its submission result is not yet confirmed.',
  })
  return updated ?? (await deps.downloadsRepo.get(record.userId, record.id)) ?? record
}

async function recoverDownloadSubmission(deps: Deps, env: Env, record: DownloadRecord): Promise<DownloadRecord> {
  const downloader = await deps.downloadersRepo.getEnabled(record.downloaderId)
  if (!downloader) {
    return record.status === 'submitting' ? markSubmissionUnknown(deps, record) : record
  }
  const laneKey = `download-submission:${record.id}`
  const owner = crypto.randomUUID()
  const now = Date.now()
  if (!(await deps.leases.acquire(laneKey, owner, now, now + 30_000))) return record
  try {
    const current = await deps.downloadsRepo.get(record.userId, record.id)
    if (!current || !['submitting', 'submissionUnknown'].includes(current.status)) return current ?? record
    try {
      return await startDownloadTask(deps, env, current)
    } catch (error) {
      if (error instanceof DownloadSubmissionRejectedError) {
        const failed = await deps.downloadsRepo.update(current.userId, current.id, current.updatedAt, {
          status: 'failed',
          error: error.message,
          completedAt: new Date().toISOString(),
        })
        if (failed) await deps.events.publish(downloadFailedOf(failed))
        return failed ?? current
      }
      const unknown = await markSubmissionUnknown(deps, current, error)
      await deps.downloadReconciliationQueue?.enqueue({ userId: current.userId, downloadId: current.id }, 60)
      return unknown
    }
  } finally {
    await deps.leases.release(laneKey, owner, Date.now())
  }
}

export async function recoverDownloadReconciliations(deps: Deps): Promise<void> {
  for (const download of await deps.downloadsRepo.listReconciliationCandidates(100)) {
    await deps.downloadReconciliationQueue?.enqueue({ userId: download.userId, downloadId: download.id })
  }
}

const PAUSABLE_STATUSES: readonly DownloadStatus[] = ['submitted', 'running', 'resuming']

export function pausable(download: DownloadRecord, downloaderKind: string | undefined): boolean {
  if (download.suspensionCreatedAt) return false
  if (downloaderKind === HOSTED_DOWNLOADER_KIND && download.status === 'queued') {
    return download.downloaderNodeId === null
  }
  if (!PAUSABLE_STATUSES.includes(download.status)) return false
  return downloaderKind !== HOSTED_DOWNLOADER_KIND || download.downloaderNodeId !== null
}

export async function suspendDownload(deps: Deps, userId: string, id: string): Promise<DownloadRecord> {
  const current = await ownedDownload(deps, userId, id)
  if (current.suspensionCreatedAt) return current
  const downloader = await deps.downloadersRepo.get(current.downloaderId)
  if (!deps.downloaderHub || !downloader || !pausable(current, downloader.kind)) {
    throw new ResourceConflictError('Only a running download can be paused.')
  }
  const queued = current.status === 'queued'
  const updated = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
    status: queued ? 'paused' : 'pausing',
    suspensionCreatedAt: new Date().toISOString(),
    queueReason: queued ? null : current.queueReason,
    downloadBps: 0,
    storageUploadBps: 0,
  })
  if (!updated) throw new StaleWriteError()
  if (queued) {
    await withdrawHostedDownload(deps, updated)
    return updated
  }
  const { delivered } = await deps.downloaderHub.pauseTask(updated.downloaderId, updated.id)
  if (delivered) return updated
  const paused = await deps.downloadsRepo.update(userId, updated.id, updated.updatedAt, { status: 'paused' })
  return paused ?? (await ownedDownload(deps, userId, id))
}

export async function resumeDownload(deps: Deps, env: Env, userId: string, id: string): Promise<DownloadRecord> {
  const current = await ownedDownload(deps, userId, id)
  if (!current.suspensionCreatedAt) throw new ResourceNotFoundError('Download suspension not found.')
  if (current.status !== 'paused') throw new ResourceConflictError('The download is still pausing.')
  const downloader = await deps.downloadersRepo.getEnabled(current.downloaderId)
  if (!downloader) throw new ResourceConflictError('The download’s downloader is no longer available.')
  if (downloader.kind === HOSTED_DOWNLOADER_KIND) return resumeHostedDownload(deps, downloader, current)
  const resuming = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
    status: 'resuming',
    suspensionCreatedAt: null,
    error: null,
  })
  if (!resuming) throw new StaleWriteError()
  await dispatchToHub(deps, env, resuming)
  return resuming
}

export async function cancelLongPausedDownloads(deps: Deps, env: Env, now = Date.now()): Promise<number> {
  const before = new Date(now - env.settings.pauseLimitMinutes * 60_000).toISOString()
  let canceled = 0
  for (const download of await deps.downloadsRepo.listPausedBefore(before, 100)) {
    try {
      await cancelDownload(deps, download.userId, download.id, PAUSE_LIMIT_REASON)
      canceled += 1
    } catch (error) {
      console.warn(
        JSON.stringify({ event: 'download.pause_limit.cancel_failed', downloadId: download.id, error: String(error) }),
      )
    }
  }
  return canceled
}

const PAUSE_LIMIT_REASON = 'Paused longer than the pause limit.'

export async function cancelDownloadsOfRequest(deps: Deps, requestId: string): Promise<void> {
  for (const download of await deps.downloadsRepo.listForRequest(requestId)) {
    if (!isTerminal(download.status)) await cancelDownload(deps, download.userId, download.id)
  }
}

export async function cancelDownload(deps: Deps, userId: string, id: string, reason?: string): Promise<DownloadRecord> {
  const current = await ownedDownload(deps, userId, id)
  if (current.cancellationCreatedAt) return current
  await withdrawHostedDownload(deps, current)
  await deps.downloaderHub?.cancelTask(current.downloaderId, current.id, reason ?? 'Canceled by user.')
  const updated = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
    status: 'canceled',
    stage: null,
    cancellationCreatedAt: new Date().toISOString(),
    downloadBps: 0,
    storageUploadBps: 0,
    ...(reason ? { error: reason } : {}),
  })
  if (!updated) throw new StaleWriteError()
  await releaseDownloadStream(deps, updated)
  return updated
}

export async function deleteDownload(deps: Deps, userId: string, id: string): Promise<void> {
  const current = await ownedDownload(deps, userId, id)
  if (!['completed', 'failed', 'canceled'].includes(current.status)) {
    throw new DownloadNotTerminalError('Only a terminal download can be deleted.')
  }
  if (!(await deps.downloadsRepo.delete(userId, id, current.updatedAt))) throw new StaleWriteError()
}

export async function managingUserId(
  deps: Deps,
  actor: { userId: string; isAdmin: boolean },
  id: string,
): Promise<string> {
  if (!actor.isAdmin) return actor.userId
  return (await deps.downloadsRepo.findById(id))?.userId ?? actor.userId
}

async function ownedDownload(deps: Deps, userId: string, id: string): Promise<DownloadRecord> {
  const current = await deps.downloadsRepo.get(userId, id)
  if (!current) throw new ResourceNotFoundError('Download not found.')
  return current
}

function isTerminal(status: DownloadRecord['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled'
}

function downloadTags(tags: readonly string[]): string[] {
  return [...tags]
}
