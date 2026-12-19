import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import {
  type DownloadRecord,
  ingestCapabilities,
  instantTransferShare,
  ShareDownloadUnavailableError,
  ShareTransferError,
  ShareTransferPartialError,
  ShareTransferUnavailableError,
  startShareDownload,
  transferShareRelease,
} from '@server/modules/acquisition'
import { isShareRelease } from '@shared/fulfilment-rules'
import { type IngestMethod, ingestMethods } from '@shared/ingest-plan'
import type { ShareTransferFailure } from '@shared/types/acquisition'
import type { RequestAttempt, RequestAttemptStatus } from '@shared/types/requests'
import { RequestForbiddenError } from '../errors'
import type { Deps } from './deps'
import { completeRequestOfTransferredFile } from './request-fulfilment'
import { assertRequestFulfillable, type RequestActor } from './requests'

export class IngestMethodUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IngestMethodUnavailableError'
  }
}

export class RequestAttemptFailedError extends Error {
  constructor(
    readonly reason: ShareTransferFailure | null,
    message = 'The chosen release could not be brought into the library.',
  ) {
    super(message)
    this.name = 'RequestAttemptFailedError'
  }
}

export interface RequestAttemptInput {
  requestId: string
  releaseId: string
  storageId: string
  method: IngestMethod
}

// [spec: requests/manual-ingest-chosen-only]
export async function attemptRequestRelease(
  deps: Deps,
  env: Env,
  actor: RequestActor,
  idempotencyKey: string,
  input: RequestAttemptInput,
): Promise<RequestAttempt> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can fulfil a request.')
  const now = Date.now()
  const found = await deps.releaseSearchesRepo.findRelease(actor.userId, input.releaseId, now)
  if (!found) throw new ResourceNotFoundError('The release is no longer listed. Search again.')
  const release = found.item
  const known = await deps.requestsRepo.get(input.requestId)
  if (!known) throw new ResourceNotFoundError('Request not found.')
  const request = await assertRequestFulfillable(deps, actor, input.requestId, {
    mediaKey: known.mediaKey,
    title: release.title,
  })
  if (!isShareRelease(release)) throw new IngestMethodUnavailableError('A torrent or file is started as a download.')
  const storage = await deps.storagesRepo?.getEnabled(input.storageId)
  if (!storage) throw new ResourceNotFoundError('Storage not found.')
  const enabled = (await deps.storagesRepo?.listEnabled()) ?? []
  const methods = ingestMethods(release, await ingestCapabilities(deps, storage, enabled))
  if (!methods.includes(input.method)) {
    throw new IngestMethodUnavailableError(`This share cannot be brought in that way onto ${storage.name}.`)
  }
  const target = { requestId: request.id, indexerId: null, mediaKey: request.mediaKey, release }
  const failed = async (error: unknown): Promise<never> => {
    if (
      error instanceof ShareTransferError ||
      error instanceof ShareTransferUnavailableError ||
      error instanceof ShareTransferPartialError
    ) {
      const record = await deps.shareTransfersRepo?.findForRelease(request.id, release.id, storage.id)
      throw new RequestAttemptFailedError(record?.error ?? null)
    }
    if (error instanceof ShareDownloadUnavailableError) throw new RequestAttemptFailedError(null, error.message)
    throw error
  }

  if (input.method === 'download') {
    const download = await startShareDownload(deps, env, {
      ...target,
      requestedByUserId: request.requestedByUserId,
      storageId: storage.id,
      attempt: idempotencyKey,
    }).catch(failed)
    return downloadAttempt(download, storage.name)
  }
  const transferred =
    input.method === 'transfer'
      ? await transferShareRelease(deps, env.connectorCredentialsSecret, {
          ...target,
          targetStorageId: storage.id,
        }).catch(failed)
      : await instantTransferShare(deps, env.connectorCredentialsSecret, {
          ...target,
          targetStorageId: storage.id,
          sourceStorageId: sourceStorageOf(enabled, release.provider),
        }).catch(failed)
  if (!transferred) throw new RequestAttemptFailedError('not-on-target')
  await completeRequestOfTransferredFile(deps, { downloadId: transferred.transferId })
  const record = await deps.shareTransfersRepo?.findById(transferred.transferId)
  if (!record) throw new ResourceNotFoundError('Transfer not found.')
  return {
    id: record.id,
    kind: 'share',
    releaseTitle: record.releaseTitle,
    storageName: storage.name,
    status: transferStatus(record.status),
    reason: record.error,
    detail: null,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  }
}

// [spec: requests/manual-ingest-attempts]
export async function listRequestAttempts(
  deps: Deps,
  actor: RequestActor,
  requestId: string,
): Promise<RequestAttempt[]> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can read how a request was fulfilled.')
  const request = await deps.requestsRepo.get(requestId)
  if (!request) throw new ResourceNotFoundError('Request not found.')
  const [transfers, downloads] = await Promise.all([
    deps.shareTransfersRepo?.listForRequest(requestId) ?? [],
    deps.downloadsRepo.listForRequest(requestId),
  ])
  const storageIds = new Set([
    ...transfers.map((record) => record.storageId),
    ...downloads.flatMap((download) => (download.storageId ? [download.storageId] : [])),
  ])
  const names = new Map<string, string>()
  for (const id of storageIds) {
    const storage = await deps.storagesRepo?.get(id)
    if (storage) names.set(id, storage.name)
  }
  const attempts: RequestAttempt[] = [
    ...transfers.map(
      (record): RequestAttempt => ({
        id: record.id,
        kind: 'share',
        releaseTitle: record.releaseTitle,
        storageName: names.get(record.storageId) ?? null,
        status: transferStatus(record.status),
        reason: record.status === 'failed' ? record.error : null,
        detail: null,
        createdAt: new Date(record.createdAt).toISOString(),
        updatedAt: new Date(record.updatedAt).toISOString(),
      }),
    ),
    ...downloads.map((download) =>
      downloadAttempt(download, download.storageId ? names.get(download.storageId) : null),
    ),
  ]
  return attempts.sort(
    (left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
  )
}

function downloadAttempt(download: DownloadRecord, storageName: string | null | undefined): RequestAttempt {
  return {
    id: download.id,
    kind: download.spec.shareSource ? 'share-download' : 'download',
    releaseTitle: download.spec.title ?? download.resultName ?? '',
    storageName: storageName ?? null,
    status: downloadStatus(download.status),
    reason: null,
    detail: download.status === 'failed' ? download.error : null,
    createdAt: download.createdAt,
    updatedAt: download.updatedAt,
  }
}

function transferStatus(status: 'transferring' | 'completed' | 'failed'): RequestAttemptStatus {
  return status === 'transferring' ? 'active' : status
}

function downloadStatus(status: DownloadRecord['status']): RequestAttemptStatus {
  return status === 'completed' || status === 'failed' || status === 'canceled' ? status : 'active'
}

function sourceStorageOf(enabled: { id: string; kind: string }[], provider: string | undefined): string {
  const source = enabled.find((storage) => storage.kind === provider)
  if (!source) throw new IngestMethodUnavailableError('No storage of the share provider is connected to read it.')
  return source.id
}
