import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import type { StorageRecord } from '@server/modules/storage'
import { isShareRelease } from '@shared/fulfilment-rules'
import { type IngestMethod, ingestMethods } from '@shared/ingest-plan'
import type {
  IndexerSearchItem,
  IngestAttempt,
  IngestAttemptStatus,
  ShareTransferFailure,
  WantedEpisodes,
} from '@shared/types/acquisition'
import type { DownloadRecord, ShareTransferRecord } from '../ports'
import type { Deps } from './deps'
import { ingestCapabilities } from './ingest-capabilities'
import { instantTransferShare, ShareTransferPartialError } from './instant-share-transfer'
import { startShareDownload } from './share-download'
import { ShareDownloadUnavailableError } from './share-source'
import { ShareTransferError, ShareTransferUnavailableError, transferShareRelease } from './share-transfer'

export class IngestMethodUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IngestMethodUnavailableError'
  }
}

/** [spec: requests/manual-ingest-chosen-only] [spec: requests/manual-ingest-without-request] */
export class IngestAttemptFailedError extends Error {
  constructor(
    readonly reason: ShareTransferFailure | null,
    message = 'The chosen release could not be brought into the library.',
  ) {
    super(message)
    this.name = 'IngestAttemptFailedError'
  }
}

export interface ShareIngestInput {
  release: IndexerSearchItem
  method: IngestMethod
  storage: StorageRecord
  mediaKey: string
  requestId: string | null
  userId: string
  indexerId: string | null
  attempt: string
  episodes?: WantedEpisodes
  fileAs?: { mediaKey: string; songKey: string }
  category?: string
}

export type ShareIngestResult =
  | { method: 'transfer' | 'instant'; transferId: string; episodeNumbers?: number[] }
  | { method: 'download'; download: DownloadRecord }

/** [spec: requests/share-outranks-torrent] [spec: requests/cross-disk-instant] [spec: requests/share-downloads] [spec: requests/manual-ingest-without-request] */
export async function ingestShare(deps: Deps, env: Env, input: ShareIngestInput): Promise<ShareIngestResult | null> {
  const { release, storage } = input
  if (!isShareRelease(release)) throw new IngestMethodUnavailableError('A torrent or file is started as a download.')
  const enabled = (await deps.storagesRepo?.listEnabled()) ?? []
  if (!ingestMethods(release, await ingestCapabilities(deps, storage, enabled)).includes(input.method)) {
    throw new IngestMethodUnavailableError(`This share cannot be brought in that way onto ${storage.name}.`)
  }
  const target = {
    requestId: input.requestId,
    indexerId: input.indexerId,
    mediaKey: input.mediaKey,
    release,
    ...(input.episodes ? { episodes: input.episodes } : {}),
  }
  if (input.method === 'download') {
    const download = await startShareDownload(deps, env, {
      ...target,
      requestedByUserId: input.userId,
      storageId: storage.id,
      attempt: input.attempt,
      ...(input.fileAs ? { fileAs: input.fileAs } : {}),
      ...(input.category ? { category: input.category } : {}),
    })
    return { method: 'download', download }
  }
  if (input.method === 'transfer') {
    const result = await transferShareRelease(deps, env.connectorCredentialsSecret, {
      ...target,
      targetStorageId: storage.id,
    })
    return { method: 'transfer', ...result }
  }
  const source = enabled.find((record) => record.kind === release.provider)
  if (!source) throw new IngestMethodUnavailableError('No storage of the share provider is connected to read it.')
  const result = await instantTransferShare(deps, env.connectorCredentialsSecret, {
    ...target,
    targetStorageId: storage.id,
    sourceStorageId: source.id,
  })
  return result ? { method: 'instant', ...result } : null
}

export async function findListedRelease(deps: Deps, searcherId: string, releaseId: string): Promise<IndexerSearchItem> {
  const found = await deps.releaseSearchesRepo.findRelease(searcherId, releaseId, Date.now())
  if (!found) throw new ResourceNotFoundError('The release is no longer listed. Search again.')
  return found.item
}

export interface ChosenShareIngestInput {
  release: IndexerSearchItem
  storageId: string
  method: IngestMethod
  mediaKey: string
  requestId: string | null
  forUserId: string
}

/** [spec: requests/manual-ingest-chosen-only] [spec: requests/manual-ingest-without-request] */
export async function ingestChosenShare(
  deps: Deps,
  env: Env,
  idempotencyKey: string,
  input: ChosenShareIngestInput,
): Promise<IngestAttempt> {
  const { release } = input
  const storage = await deps.storagesRepo?.getEnabled(input.storageId)
  if (!storage) throw new ResourceNotFoundError('Storage not found.')
  const failed = async (fallback: ShareTransferFailure | null) => {
    const record = await deps.shareTransfersRepo?.findForRelease(input.requestId, release.id, input.storageId)
    return new IngestAttemptFailedError(record?.error ?? fallback)
  }
  let result: ShareIngestResult | null
  try {
    result = await ingestShare(deps, env, {
      release,
      method: input.method,
      storage,
      mediaKey: input.mediaKey,
      requestId: input.requestId,
      userId: input.forUserId,
      indexerId: null,
      attempt: idempotencyKey,
    })
  } catch (error) {
    if (
      error instanceof ShareTransferError ||
      error instanceof ShareTransferUnavailableError ||
      error instanceof ShareTransferPartialError
    ) {
      throw await failed(null)
    }
    if (error instanceof ShareDownloadUnavailableError) throw new IngestAttemptFailedError(null, error.message)
    throw error
  }
  // [spec: requests/manual-ingest-attempts]
  if (!result) throw await failed('not-on-target')
  if (result.method === 'download') return downloadAttempt(result.download, storage.name)
  const record = await deps.shareTransfersRepo?.findById(result.transferId)
  if (!record) throw new ResourceNotFoundError('Transfer not found.')
  return transferAttempt(record, storage.name)
}

/** [spec: requests/manual-ingest-attempts] */
export async function listRequestIngestAttempts(deps: Deps, requestId: string): Promise<IngestAttempt[]> {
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
  const attempts = [
    ...transfers.map((record) => transferAttempt(record, names.get(record.storageId) ?? null)),
    ...downloads.map((download) =>
      downloadAttempt(download, download.storageId ? (names.get(download.storageId) ?? null) : null),
    ),
  ]
  return attempts.sort(
    (left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
  )
}

/** [spec: requests/share-transfer-resumes] */
export async function requestOfFiledTransfer(deps: Deps, transferId: string): Promise<string | null> {
  const transfer = await deps.shareTransfersRepo?.findById(transferId)
  return transfer && transfer.filedAt !== null ? transfer.requestId : null
}

function transferAttempt(record: ShareTransferRecord, storageName: string | null): IngestAttempt {
  return {
    id: record.id,
    kind: 'share',
    releaseTitle: record.releaseTitle,
    storageName,
    status: record.status === 'transferring' ? 'active' : record.status,
    reason: record.status === 'failed' ? record.error : null,
    detail: null,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  }
}

function downloadAttempt(download: DownloadRecord, storageName: string | null): IngestAttempt {
  return {
    id: download.id,
    kind: download.spec.shareSource ? 'share-download' : 'download',
    releaseTitle: download.spec.title ?? download.resultName ?? '',
    storageName,
    status: downloadStatus(download.status),
    reason: null,
    detail: download.status === 'failed' ? download.error : null,
    createdAt: download.createdAt,
    updatedAt: download.updatedAt,
  }
}

function downloadStatus(status: DownloadRecord['status']): IngestAttemptStatus {
  return status === 'completed' || status === 'failed' || status === 'canceled' ? status : 'active'
}

/** [spec: requests/manual-ingest-without-request] */
export async function getIngestAttempt(deps: Deps, id: string): Promise<IngestAttempt | null> {
  const transfer = await deps.shareTransfersRepo?.findById(id)
  const download = transfer ? null : await deps.downloadsRepo.findById(id)
  if (!transfer && !download?.spec.shareSource) return null
  const storageId = transfer?.storageId ?? download?.storageId ?? null
  const storageName = storageId ? ((await deps.storagesRepo?.get(storageId))?.name ?? null) : null
  return transfer ? transferAttempt(transfer, storageName) : downloadAttempt(download as DownloadRecord, storageName)
}
