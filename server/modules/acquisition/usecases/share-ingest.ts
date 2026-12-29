import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import { type StorageRecord, shareLinkProvider } from '@server/modules/storage'
import { isShareRelease } from '@shared/fulfilment-rules'
import { ingestAction } from '@shared/ingest-plan'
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
import { releaseKey } from './release-refusals'
import { copyShareByDigests } from './share-digest-copy'
import {
  ShareTransferError,
  ShareTransferPartialError,
  type ShareTransferResult,
  ShareTransferUnavailableError,
  transferShareRelease,
} from './share-transfer'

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
  storage: StorageRecord
  mediaKey: string
  requestId: string | null
  indexerId: string | null
  episodes?: WantedEpisodes
  acceptsShortFilm?: boolean
}

export interface ShareIngestResult extends ShareTransferResult {
  action: 'transfer' | 'instant'
}

/** [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant] [spec: requests/manual-ingest-without-request] */
export async function ingestShare(deps: Deps, env: Env, input: ShareIngestInput): Promise<ShareIngestResult | null> {
  const { release, storage } = input
  if (!isShareRelease(release)) throw new IngestMethodUnavailableError('A torrent or file is started as a download.')
  const enabled = (await deps.storagesRepo?.listEnabled()) ?? []
  const action = ingestAction(release, await ingestCapabilities(deps, storage, enabled))
  if (action !== 'transfer' && action !== 'instant') {
    throw new IngestMethodUnavailableError(`This share cannot be brought onto ${storage.name}.`)
  }
  const target = {
    requestId: input.requestId,
    indexerId: input.indexerId,
    mediaKey: input.mediaKey,
    release,
    targetStorageId: storage.id,
    ...(input.episodes ? { episodes: input.episodes } : {}),
    ...(input.acceptsShortFilm ? { acceptsShortFilm: true } : {}),
  }
  if (action === 'transfer') {
    return { action, ...(await transferShareRelease(deps, env.connectorCredentialsSecret, target)) }
  }
  const source = enabled.find((record) => record.kind === release.provider)
  if (!source) throw new IngestMethodUnavailableError('No storage of the share provider is connected to read it.')
  const result = await copyShareByDigests(deps, env.connectorCredentialsSecret, {
    ...target,
    sourceStorageId: source.id,
  })
  return result ? { action, ...result } : null
}

export async function findListedRelease(deps: Deps, searcherId: string, releaseId: string): Promise<IndexerSearchItem> {
  const found = await deps.releaseSearchesRepo.findRelease(searcherId, releaseId, Date.now())
  if (!found) throw new ResourceNotFoundError('The release is no longer listed. Search again.')
  return found.item
}

export interface ChosenShareIngestInput {
  release: IndexerSearchItem
  storageId: string
  mediaKey: string
  requestId: string | null
}

/** [spec: requests/manual-ingest-chosen-only] [spec: requests/manual-ingest-without-request] */
export async function ingestChosenShare(deps: Deps, env: Env, input: ChosenShareIngestInput): Promise<IngestAttempt> {
  const { release } = input
  const storage = await deps.storagesRepo?.getEnabled(input.storageId)
  if (!storage) throw new ResourceNotFoundError('Storage not found.')
  const failed = async (fallback: ShareTransferFailure | null) => {
    const record = await deps.shareTransfersRepo?.findForRelease(input.requestId, release.id, input.storageId)
    return new IngestAttemptFailedError(record?.error ?? fallback, record?.errorDetail ?? undefined)
  }
  // [spec: indexing/releases/fake-share-chosen-again]
  const work = { mediaKey: input.mediaKey, requestId: null }
  const key = releaseKey(release)
  const refusals = await deps.releaseRefusalsRepo.listFor(work, Date.now())
  const isKnownFake = refusals.some((refusal) => refusal.releaseKey === key && refusal.fake !== null)
  let result: ShareIngestResult | null
  try {
    result = await ingestShare(deps, env, {
      release,
      storage,
      mediaKey: input.mediaKey,
      requestId: input.requestId,
      indexerId: null,
      acceptsShortFilm: isKnownFake,
    })
  } catch (error) {
    if (
      error instanceof ShareTransferError ||
      error instanceof ShareTransferUnavailableError ||
      error instanceof ShareTransferPartialError
    ) {
      throw await failed(null)
    }
    throw error
  }
  // [spec: requests/manual-ingest-attempts]
  if (!result) throw await failed('not-on-target')
  if (isKnownFake) await deps.releaseRefusalsRepo.forgetFake({ mediaKey: input.mediaKey, releaseKey: key })
  const record = await deps.shareTransfersRepo?.findById(result.transferId)
  if (!record) throw new ResourceNotFoundError('Transfer not found.')
  return transferAttempt(record, storage)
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
  const storages = new Map<string, StorageRecord>()
  for (const id of storageIds) {
    const storage = await deps.storagesRepo?.get(id)
    if (storage) storages.set(id, storage)
  }
  const attempts = [
    ...transfers.map((record) => transferAttempt(record, storages.get(record.storageId) ?? null)),
    ...downloads.map((download) =>
      downloadAttempt(download, download.storageId ? (storages.get(download.storageId)?.name ?? null) : null),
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

/** [spec: requests/manual-ingest-attempts] */
function transferAttempt(record: ShareTransferRecord, storage: StorageRecord | null): IngestAttempt {
  const provider = shareLinkProvider(record.shareUrl)
  return {
    id: record.id,
    kind: storage && provider && provider !== storage.kind ? 'instant' : 'transfer',
    releaseTitle: record.releaseTitle,
    storageName: storage?.name ?? null,
    status: record.status === 'transferring' ? 'active' : record.status,
    reason: record.status === 'failed' ? record.error : null,
    detail: record.status === 'failed' ? (record.errorDetail ?? null) : null,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  }
}

function downloadAttempt(download: DownloadRecord, storageName: string | null): IngestAttempt {
  return {
    id: download.id,
    kind: 'download',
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
  if (!transfer) return null
  return transferAttempt(transfer, (await deps.storagesRepo?.get(transfer.storageId)) ?? null)
}
