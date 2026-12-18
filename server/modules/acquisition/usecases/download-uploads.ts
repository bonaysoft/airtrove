import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import {
  IdempotencyConflictError,
  NoArchivableFilesError,
  ResourceConflictError,
  ResourceNotFoundError,
  ResourceUnavailableError,
  StaleWriteError,
} from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import {
  type DriveHashes,
  DriveProofRequired,
  openRapidUploadChallenge,
  type RapidUploadChallenge,
  redeemRapidUploadTicket,
  resolveStorageConfig,
  type StorageGateway,
} from '@server/modules/storage'
import type { DownloadUploadSession, LeftOutFile } from '@shared/types/acquisition'
import type { DownloadUploadPartGrant, StorageKind } from '@shared/types/storage'
import type { DownloadRecord, DownloadUploadPartRecord, DownloadUploadRecord } from '../ports'
import { type DownloadedFile, planArchive } from './archive'
import type { Deps } from './deps'
import { downloadArchivedOf, downloadCompletedOf, downloadFailedOf } from './download-events'
import { releaseDownloadStream } from './download-streams'
import { type DownloadUploadTokenClaims, UploadTokenScopeMismatchError } from './download-upload-token'
import { archiveSubject } from './kinds'
import { type GrantScope, relayGrants, verifyRelayedParts } from './upload-relay'

const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024
const MAX_PART_SIZE_BYTES = 100 * 1024 * 1024
const MAX_INITIAL_GRANTS = 10
const DEFAULT_GRANT_TTL_SECONDS = 900
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000
const RESUME_PARTS_MODE = 'resume_parts'

export class NoMatchingFilesError extends NoArchivableFilesError {
  override message = 'No files in this download match the requested work.'

  constructor(readonly leftOutFiles: LeftOutFile[]) {
    super()
  }
}

export class ManifestProofRequired extends Error {
  constructor(readonly proof: { path: string; key: string; start: number; end: number }) {
    super('The drive requires an additional proof for this file.')
  }
}

export interface FileContentHash {
  sha1: string
  proof: string
}

export interface DownloadManifestInput {
  downloadId: string
  files: Array<DownloadedFile & { contentHash?: FileContentHash; digests?: DriveHashes }>
  partSizeBytes?: number
  uploadModes?: string[]
  uploadTicket?: string
}

export interface DownloadManifestEntry {
  sourcePath: string
  upload: DownloadUploadSession
}

export function downloadUploadEtag(record: Pick<DownloadUploadRecord, 'id' | 'updatedAt'>): string {
  return `"download-upload-${record.id}-${record.updatedAt}"`
}

async function uploadingDownload(deps: Deps, claims: DownloadUploadTokenClaims, downloadId: string) {
  if (claims.downloadId !== downloadId) throw new UploadTokenScopeMismatchError()
  const download = await deps.downloadsRepo.get(claims.userId, downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  if (download.storageId !== claims.storageId) throw new UploadTokenScopeMismatchError()
  if (download.status === 'completed' || download.status === 'canceled' || download.status === 'failed') {
    throw new ResourceConflictError('Upload sessions cannot be created for terminal downloads.')
  }
  return download
}

// [spec: storages/aliyundrive-rapid-upload]
export async function openDownloadUploadChallenge(
  deps: Deps,
  credentialsSecret: string,
  claims: DownloadUploadTokenClaims,
  downloadId: string,
): Promise<RapidUploadChallenge | null> {
  await uploadingDownload(deps, claims, downloadId)
  const { config } = await resolveStorageConfig(deps, credentialsSecret, claims.storageId)
  return openRapidUploadChallenge(credentialsSecret, claims.storageId, config, requireStorageGateway(deps, config.kind))
}

export async function submitDownloadManifest(
  deps: Deps,
  credentialsSecret: string,
  claims: GrantScope,
  input: DownloadManifestInput,
): Promise<DownloadManifestEntry[]> {
  const uploadsRepo = requireDownloadUploadsRepo(deps)
  const download = await uploadingDownload(deps, claims, input.downloadId)

  const { record: storage, config } = await resolveStorageConfig(deps, credentialsSecret, claims.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  // [spec: storages/parts-in-order-node-outdated]
  if (gateway.uploadMode === 'sequential' && !input.uploadModes?.includes('sequential')) {
    throw new ResourceConflictError(
      `This download node is too old to upload to the ${storage.name} storage, which takes the parts of a file only in order; update the download node and retry the download.`,
    )
  }
  const directories = config.options.directories
  const work = await archiveSubject(deps.mediaKinds.acquisition, deps, download, directories)
  const { placements, leftOut } = planArchive(input.files, work, directories)
  await deps.downloadsRepo.recordLeftOutFiles(download.id, leftOut)
  if (placements.length === 0) {
    await failDownloadOnRefusal(deps, claims.userId, download.id, uploadsRepo)
    throw new NoMatchingFilesError(leftOut)
  }
  const prefix = config.prefix?.replace(/^\/+|\/+$/gu, '')
  const ticketed = input.uploadTicket
    ? await redeemRapidUploadTicket(credentialsSecret, claims.storageId, config, gateway, input.uploadTicket)
    : null
  const sources = new Map(input.files.map((file) => [file.path, file]))
  const entries: DownloadManifestEntry[] = []
  let opened = 0
  for (const placement of placements) {
    const partSizeBytes = normalizePartSize(input.partSizeBytes, placement.sizeBytes)
    const idempotencyKey = `manifest:${await hashSecret(placement.sourcePath)}`
    const requestHash = await hashSecret(
      JSON.stringify({
        sizeBytes: placement.sizeBytes,
        fileIdx: placement.fileIdx,
        fileCount: placements.length,
        ...(gateway.digests
          ? {
              content: gateway.digests.algorithms.map(
                (algorithm) => sources.get(placement.sourcePath)?.digests?.[algorithm],
              ),
            }
          : {}),
      }),
    )
    const objectKey = [prefix, placement.path].filter(Boolean).join('/')
    const existing = await uploadsRepo.findByIdempotency(download.id, idempotencyKey)
    if (existing) {
      if (existing.requestHash !== requestHash || existing.objectKey !== objectKey) throw new IdempotencyConflictError()
      if (existing.status !== 'open' || gateway.uploadMode !== 'sequential') {
        entries.push({
          sourcePath: placement.sourcePath,
          upload: await resumeSession(gateway, config, existing, claims),
        })
        continue
      }
      const resumed = input.uploadModes?.includes(RESUME_PARTS_MODE)
        ? await resumeUploadedParts(gateway, config, existing, claims)
        : null
      if (resumed) {
        entries.push({ sourcePath: placement.sourcePath, upload: resumed })
        continue
      }
      // [spec: storages/parts-in-order-restarted]
      await gateway.abortMultipartUpload(config, {
        objectKey: existing.objectKey,
        providerUploadId: existing.providerUploadId,
      })
    }

    const source = sources.get(placement.sourcePath)
    const proof = ticketed ? source?.contentHash : undefined
    const digests = gateway.digests ? source?.digests : undefined
    if (gateway.digests && !digests)
      throw new ResourceConflictError('This storage requires file digests. Update the download node and retry.')
    const contentHash = proof && ticketed ? { ...proof, seed: ticketed.seed } : undefined
    const created = await gateway
      .createMultipartUpload(ticketed?.config ?? config, {
        objectKey,
        fileName: placement.fileName,
        totalBytes: placement.sizeBytes,
        partSizeBytes,
        contentType: placement.contentType,
        ...(contentHash ? { contentHash } : {}),
        ...(digests ? { digests } : {}),
      })
      .catch((error: unknown) => {
        if (
          error instanceof DriveProofRequired &&
          config.kind === '115' &&
          !digests?.proof &&
          error.start >= 0 &&
          error.end >= error.start &&
          error.end < placement.sizeBytes
        ) {
          throw new ManifestProofRequired({
            path: placement.sourcePath,
            key: error.key,
            start: error.start,
            end: error.end,
          })
        }
        throw error
      })
    const effectivePartSize = created.partSizeBytes ?? partSizeBytes
    const now = Date.now()
    const isInstant = created.instant === true
    const record: DownloadUploadRecord = {
      id: generateUuidV7(now),
      downloadId: download.id,
      storageId: claims.storageId,
      idempotencyKey,
      requestHash,
      objectKey,
      fileName: placement.fileName,
      contentType: placement.contentType,
      fileIdx: placement.fileIdx,
      fileCount: placements.length,
      totalBytes: placement.sizeBytes,
      partSizeBytes: effectivePartSize,
      partCount: created.partCount ?? Math.max(1, Math.ceil(placement.sizeBytes / effectivePartSize)),
      providerUploadId: created.providerUploadId,
      status: isInstant ? 'completed' : 'open',
      completedParts: created.uploadedParts ?? [],
      resultEtag: isInstant ? (created.resultEtag ?? null) : null,
      expiresAt: created.expiresAt ?? now + UPLOAD_SESSION_TTL_MS,
      completedAt: isInstant ? now : null,
      canceledAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    if (existing) {
      const reopened = await uploadsRepo.reopen(download.id, existing.id, existing.updatedAt, {
        partSizeBytes: record.partSizeBytes,
        partCount: record.partCount,
        completedParts: record.completedParts,
        providerUploadId: record.providerUploadId,
        status: record.status,
        resultEtag: record.resultEtag,
        expiresAt: record.expiresAt,
        completedAt: record.completedAt,
      })
      if (!reopened) throw new StaleWriteError()
      Object.assign(record, { id: reopened.id, createdAt: reopened.createdAt, updatedAt: reopened.updatedAt })
    } else if (!(await uploadsRepo.create(record))) {
      const raced = await uploadsRepo.findByIdempotency(download.id, idempotencyKey)
      if (!raced || raced.requestHash !== requestHash || raced.objectKey !== objectKey)
        throw new IdempotencyConflictError()
      entries.push({ sourcePath: placement.sourcePath, upload: await resumeSession(gateway, config, raced, claims) })
      continue
    }
    if (isInstant) {
      await publishArchivedFile(deps, download, record)
      entries.push({ sourcePath: placement.sourcePath, upload: toSession(record, []) })
      continue
    }
    opened += 1
    if (gateway.relayPart) {
      entries.push({ sourcePath: placement.sourcePath, upload: await resumeSession(gateway, config, record, claims) })
      continue
    }
    const parts = created.initialParts
      ? created.initialParts.slice(0, MAX_INITIAL_GRANTS)
      : await presignPartBatch(
          gateway,
          config,
          claims,
          record,
          range(1, Math.min(record.partCount, MAX_INITIAL_GRANTS)),
        )
    entries.push({ sourcePath: placement.sourcePath, upload: toSession(record, parts, gateway) })
  }

  const current = (await deps.downloadsRepo.get(claims.userId, download.id)) ?? download
  if (opened > 0) {
    await deps.downloadsRepo.update(claims.userId, current.id, current.updatedAt, {
      status: 'running',
      stage: 'uploading',
      totalBytes: placements.reduce((sum, placement) => sum + placement.sizeBytes, 0),
      resultName: current.resultName ?? placements[0].fileName,
    })
  } else {
    await completeDownloadIfArchived(deps, claims.userId, current.id, storage.bucket, Date.now())
  }
  return entries
}

async function resumeSession(
  gateway: StorageGateway,
  config: Parameters<StorageGateway['presignUploadPart']>[0],
  upload: DownloadUploadRecord,
  claims: GrantScope,
): Promise<DownloadUploadSession> {
  if (gateway.relayPart && upload.status === 'open') {
    const held = await resumeUploadedParts(gateway, config, upload, claims)
    if (held) return held
  }
  const parts =
    upload.status === 'open'
      ? await presignPartBatch(
          gateway,
          config,
          claims,
          upload,
          range(1, Math.min(upload.partCount, MAX_INITIAL_GRANTS)),
        )
      : []
  return toSession(upload, parts, gateway)
}

// [spec: storages/parts-in-order-resumed]
async function resumeUploadedParts(
  gateway: StorageGateway,
  config: Parameters<StorageGateway['presignUploadPart']>[0],
  upload: DownloadUploadRecord,
  claims: GrantScope,
): Promise<DownloadUploadSession | null> {
  const uploaded = gateway.relayPart
    ? upload.completedParts
    : await gateway.listUploadedParts?.(config, {
        objectKey: upload.objectKey,
        providerUploadId: upload.providerUploadId,
      })
  if (!uploaded) return null
  const held = new Set(uploaded.map((part) => part.partNumber))
  const missing = range(1, upload.partCount).filter((part) => !held.has(part))
  const parts =
    missing.length > 0
      ? await presignPartBatch(gateway, config, claims, upload, missing.slice(0, MAX_INITIAL_GRANTS))
      : []
  return {
    ...toSession(upload, parts, gateway),
    uploadedParts: uploaded.filter((part) => part.partNumber <= upload.partCount),
  }
}

export async function getDownloadUpload(
  deps: Deps,
  claims: DownloadUploadTokenClaims,
  downloadId: string,
  uploadId: string,
): Promise<DownloadUploadSession> {
  const { upload } = await loadScopedUpload(deps, claims, downloadId, uploadId)
  return toSession(upload)
}

export async function createDownloadUploadPartGrants(
  deps: Deps,
  credentialsSecret: string,
  claims: GrantScope,
  downloadId: string,
  uploadId: string,
  partNumbers: number[],
): Promise<{ uploadId: string; grants: DownloadUploadPartGrant[] }> {
  const { upload } = await loadScopedUpload(deps, claims, downloadId, uploadId)
  if (upload.status !== 'open') {
    throw new ResourceConflictError(`Cannot issue part grants for a ${upload.status} upload session.`)
  }
  const uniqueParts = [...new Set(partNumbers)].sort((a, b) => a - b)
  for (const partNumber of uniqueParts) {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > upload.partCount) {
      throw new ResourceConflictError(`Part number ${partNumber} is out of range (1..${upload.partCount}).`)
    }
  }
  const { config } = await resolveStorageConfig(deps, credentialsSecret, upload.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  const grants = await presignPartBatch(gateway, config, claims, upload, uniqueParts)
  return { uploadId: upload.id, grants }
}

export async function completeDownloadUpload(
  deps: Deps,
  credentialsSecret: string,
  claims: DownloadUploadTokenClaims,
  downloadId: string,
  uploadId: string,
  parts: DownloadUploadPartRecord[],
): Promise<{ session: DownloadUploadSession; created: boolean }> {
  const { download, upload } = await loadScopedUpload(deps, claims, downloadId, uploadId)
  if (upload.status === 'canceled') {
    throw new ResourceConflictError('Cannot complete a canceled upload session.')
  }
  const { record: storage, config } = await resolveStorageConfig(deps, credentialsSecret, upload.storageId)
  if (upload.status === 'completed') {
    await completeDownloadIfArchived(deps, claims.userId, download.id, storage.bucket, upload.completedAt ?? Date.now())
    return { session: toSession(upload), created: false }
  }

  const gateway = requireStorageGateway(deps, config.kind)
  if (gateway.relayPart) verifyRelayedParts(upload, parts)
  const completedResult = await gateway.completeMultipartUpload(config, {
    objectKey: upload.objectKey,
    providerUploadId: upload.providerUploadId,
    parts,
  })

  const now = Date.now()
  const uploadsRepo = requireDownloadUploadsRepo(deps)
  const updatedUpload = await uploadsRepo.complete(downloadId, uploadId, upload.updatedAt, {
    parts,
    resultEtag: completedResult.etag,
    completedAt: now,
  })
  if (!updatedUpload) throw new StaleWriteError()

  await publishArchivedFile(deps, download, updatedUpload)
  await completeDownloadIfArchived(deps, claims.userId, download.id, storage.bucket, now)

  return { session: toSession(updatedUpload), created: true }
}

const ENDED_STATUSES: ReadonlyArray<DownloadRecord['status']> = ['completed', 'canceled', 'failed']

const COMPLETE_ATTEMPTS = 5

// ! End the download on the Worker: the agent's task.failed can be lost on a reconnect.
// ! A refusal is only terminal before anything uploaded, so a refused replay keeps the download retryable.
async function failDownloadOnRefusal(
  deps: Deps,
  userId: string,
  downloadId: string,
  uploadsRepo: NonNullable<Deps['downloadUploadsRepo']>,
): Promise<void> {
  const current = await deps.downloadsRepo.get(userId, downloadId)
  if (!current || ENDED_STATUSES.includes(current.status)) return
  const uploads = await uploadsRepo.listByDownload(downloadId)
  if (uploads.some((upload) => upload.status !== 'canceled')) return
  const failed = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
    status: 'failed',
    error: 'No files in this download match the requested work (/problems/no-matching-files).',
    downloadBps: 0,
    storageUploadBps: 0,
  })
  if (failed) await deps.events.publish(downloadFailedOf(failed))
}

async function completeDownloadIfArchived(
  deps: Deps,
  userId: string,
  downloadId: string,
  bucket: string,
  now: number,
): Promise<void> {
  const uploads = await requireDownloadUploadsRepo(deps).listByDownload(downloadId)
  const live = uploads.filter((upload) => upload.status !== 'canceled')
  const archived = live
    .filter((upload) => upload.status === 'completed')
    .sort((a, b) => a.objectKey.localeCompare(b.objectKey, 'en', { numeric: true }) || a.id.localeCompare(b.id))
  const expected = Math.max(1, ...live.map((upload) => upload.fileCount ?? 1))
  const [primary] = archived
  if (!primary || archived.length < expected) return

  const archivedBytes = archived.reduce((sum, upload) => sum + upload.totalBytes, 0)
  for (let attempt = 0; attempt < COMPLETE_ATTEMPTS; attempt++) {
    const download = await deps.downloadsRepo.get(userId, downloadId)
    if (!download || ENDED_STATUSES.includes(download.status)) return
    const completed = await deps.downloadsRepo.update(userId, download.id, download.updatedAt, {
      status: 'completed',
      stage: 'uploading',
      downloadedBytes: Math.max(download.downloadedBytes, archivedBytes),
      storageUploadedBytes: archivedBytes,
      totalBytes: archivedBytes,
      downloadBps: 0,
      storageUploadBps: 0,
      resultObjectId: primary.objectKey,
      resultName: primary.fileName,
      resultTargetFolder: bucket,
      completedAt: new Date(now).toISOString(),
    })
    if (!completed) continue
    await releaseDownloadStream(deps, completed)
    await deps.events.publish(downloadCompletedOf(completed))
    return
  }
  throw new StaleWriteError()
}

export async function cancelDownloadUpload(
  deps: Deps,
  credentialsSecret: string,
  claims: DownloadUploadTokenClaims,
  downloadId: string,
  uploadId: string,
): Promise<{ session: DownloadUploadSession; created: boolean }> {
  const { upload } = await loadScopedUpload(deps, claims, downloadId, uploadId)
  if (upload.status === 'canceled') {
    return { session: toSession(upload), created: false }
  }
  if (upload.status === 'completed') {
    throw new ResourceConflictError('Cannot cancel a completed upload session.')
  }

  const { config } = await resolveStorageConfig(deps, credentialsSecret, upload.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  await gateway.abortMultipartUpload(config, {
    objectKey: upload.objectKey,
    providerUploadId: upload.providerUploadId,
  })

  const uploadsRepo = requireDownloadUploadsRepo(deps)
  const updatedUpload = await uploadsRepo.cancel(downloadId, uploadId, upload.updatedAt, Date.now())
  if (!updatedUpload) throw new StaleWriteError()
  return { session: toSession(updatedUpload), created: true }
}

async function loadScopedUpload(deps: Deps, claims: DownloadUploadTokenClaims, downloadId: string, uploadId: string) {
  if (claims.downloadId !== downloadId) {
    throw new UploadTokenScopeMismatchError()
  }
  const download = await deps.downloadsRepo.get(claims.userId, downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  if (download.storageId !== claims.storageId) {
    throw new UploadTokenScopeMismatchError()
  }
  const uploadsRepo = requireDownloadUploadsRepo(deps)
  const upload = await uploadsRepo.get(downloadId, uploadId)
  if (!upload) throw new ResourceNotFoundError('Upload session not found.')
  if (upload.storageId !== claims.storageId) {
    throw new UploadTokenScopeMismatchError()
  }
  return { download, upload }
}

async function presignPartBatch(
  gateway: StorageGateway,
  config: Parameters<typeof gateway.presignUploadPart>[0],
  claims: GrantScope,
  upload: DownloadUploadRecord,
  partNumbers: number[],
): Promise<DownloadUploadPartGrant[]> {
  if (gateway.relayPart) return relayGrants(config, claims, upload, partNumbers)
  if (gateway.presignUploadParts) {
    return gateway.presignUploadParts(config, {
      objectKey: upload.objectKey,
      providerUploadId: upload.providerUploadId,
      partNumbers,
      partSizeBytes: upload.partSizeBytes,
      totalBytes: upload.totalBytes,
      expiresInSeconds: DEFAULT_GRANT_TTL_SECONDS,
    })
  }
  return Promise.all(
    partNumbers.map((partNumber) =>
      gateway.presignUploadPart(config, {
        objectKey: upload.objectKey,
        providerUploadId: upload.providerUploadId,
        partNumber,
        partSizeBytes: upload.partSizeBytes,
        totalBytes: upload.totalBytes,
        expiresInSeconds: DEFAULT_GRANT_TTL_SECONDS,
      }),
    ),
  )
}

function normalizePartSize(requested: number | undefined, totalBytes: number): number {
  if (requested === undefined) return Math.min(DEFAULT_PART_SIZE_BYTES, Math.max(1, totalBytes))
  return Math.max(1, Math.min(MAX_PART_SIZE_BYTES, Math.trunc(requested)))
}

function range(start: number, end: number): number[] {
  const result: number[] = []
  for (let i = start; i <= end; i += 1) result.push(i)
  return result
}

function requireDownloadUploadsRepo(deps: Deps) {
  if (!deps.downloadUploadsRepo) throw new ResourceUnavailableError('Download uploads repository is not configured.')
  return deps.downloadUploadsRepo
}

function requireStorageGateway(deps: Deps, kind: StorageKind) {
  const gateway = deps.storageGateways?.[kind]
  if (!gateway) throw new ResourceUnavailableError('Storage gateway is not configured.')
  return gateway
}

async function publishArchivedFile(deps: Deps, download: DownloadRecord, upload: DownloadUploadRecord) {
  await deps.events.publish(downloadArchivedOf(archivedFile(download, upload)))
}

function archivedFile(download: DownloadRecord, upload: DownloadUploadRecord): ArchivedFile {
  return {
    downloadId: download.id,
    mediaKey: download.resourceKey,
    releaseTitle: download.spec.title ?? null,
    infoHash: download.infoHash,
    storageId: upload.storageId,
    objectKey: upload.objectKey,
    fileName: upload.fileName,
    contentType: upload.contentType,
    sizeBytes: upload.totalBytes,
    fileIdx: upload.fileIdx,
    category: download.spec.category ?? null,
  }
}

function toSession(
  record: DownloadUploadRecord,
  parts?: DownloadUploadPartGrant[],
  gateway?: Pick<StorageGateway, 'uploadMode'>,
): DownloadUploadSession {
  const open = record.status === 'open'
  const resumable = gateway?.uploadMode === 'content_range' && open
  const sequential = gateway?.uploadMode === 'sequential' && open
  return {
    id: record.id,
    downloadId: record.downloadId,
    storageId: record.storageId,
    objectKey: record.objectKey,
    fileName: record.fileName,
    contentType: record.contentType,
    fileIdx: record.fileIdx,
    totalBytes: record.totalBytes,
    partSizeBytes: record.partSizeBytes,
    partCount: record.partCount,
    status: record.status,
    resultEtag: record.resultEtag,
    expiresAt: record.expiresAt,
    completedAt: record.completedAt,
    canceledAt: record.canceledAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(parts ? { parts } : {}),
    ...(resumable ? { uploadMode: 'content_range' as const, uploadUrl: record.providerUploadId } : {}),
    ...(sequential ? { uploadMode: 'sequential' as const } : {}),
  }
}
