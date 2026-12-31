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
  displayPath,
  openRapidUploadChallenge,
  type RapidUploadChallenge,
  redeemRapidUploadTicket,
  removeSavedFile,
  resolveStorageConfig,
  type StorageGateway,
} from '@server/modules/storage'
import type { DownloadUploadSession, LeftOutFile } from '@shared/types/acquisition'
import type { DownloadUploadPartGrant, StorageKind } from '@shared/types/storage'
import { isSuspended } from '../domain/node-task-events'
import type { DownloadUploadPartRecord, DownloadUploadRecord } from '../ports'
import { type DownloadedFile, normalizePath, planArchive } from './archive'
import {
  archivedFileKey,
  archivedObjectKey,
  claimArchive,
  completeDownloadIfArchived,
  ENDED_STATUSES,
  LOOKED_UP_REQUEST,
  publishArchivedFile,
  requireDownloadUploadsRepo,
} from './archived-files'
import type { Deps } from './deps'
import { type DownloadUploadTokenClaims, UploadTokenScopeMismatchError } from './download-upload-token'
import { archiveSubject } from './kinds'
import { failDownloadOnRefusal } from './refused-downloads'
import { type GrantScope, pipelineRegion, relayGrants, routeGrants, verifyRelayedParts } from './upload-relay'

const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024
const MAX_PART_SIZE_BYTES = 100 * 1024 * 1024
const MAX_INITIAL_GRANTS = 10
const DEFAULT_GRANT_TTL_SECONDS = 900
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000
const RESUME_PARTS_MODE = 'resume_parts'
const MANIFEST_CLAIM = { leaseMs: 5_000, waitMs: 45_000 }
const STAGE_ATTEMPTS = 5

export class NoMatchingFilesError extends NoArchivableFilesError {
  override message = 'No files in this download match the requested work.'

  constructor(readonly leftOutFiles: LeftOutFile[]) {
    super()
  }
}

export class ManifestProofRequired extends Error {
  constructor(readonly proof: { path: string; key: string; start: number; end: number; secondStart?: number }) {
    super('The drive requires an additional proof for this file.')
  }
}

export interface DownloadManifestInput {
  downloadId: string
  files: DownloadedFile[]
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

async function scopedDownload(deps: Deps, claims: DownloadUploadTokenClaims, downloadId: string) {
  if (claims.downloadId !== downloadId) throw new UploadTokenScopeMismatchError()
  const download = await deps.downloadsRepo.get(claims.userId, downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  if (download.storageId !== claims.storageId || download.downloaderId !== claims.downloaderId)
    throw new UploadTokenScopeMismatchError()
  return download
}

async function uploadingDownload(deps: Deps, claims: DownloadUploadTokenClaims, downloadId: string) {
  const download = await scopedDownload(deps, claims, downloadId)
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
  const target = await resolveStorageConfig(deps, credentialsSecret, claims.storageId)
  const gateway = requireStorageGateway(deps, target.config.kind)
  if (gateway.lookedUpHashes?.(target.config)) await endLookUps(deps, claims, input.downloadId)
  return archiveManifest(deps, credentialsSecret, claims, input, target, gateway)
}

// [spec: downloads/hash-cache/torrents/torrent-not-held-up]
async function endLookUps(deps: Deps, claims: GrantScope, downloadId: string): Promise<void> {
  for (let attempt = 0; attempt < STAGE_ATTEMPTS; attempt++) {
    const { stage, updatedAt } = await uploadingDownload(deps, claims, downloadId)
    if (stage === 'uploading') break
    if (await deps.downloadsRepo.update(claims.userId, downloadId, updatedAt, { stage: 'uploading' })) break
  }
  const release = await claimArchive(deps, downloadId, MANIFEST_CLAIM)
  if (!release) throw new ResourceUnavailableError('A file of this download is still being saved. Try again.')
  await release()
}

async function archiveManifest(
  deps: Deps,
  credentialsSecret: string,
  claims: GrantScope,
  input: DownloadManifestInput,
  { record: storage, config }: Awaited<ReturnType<typeof resolveStorageConfig>>,
  gateway: StorageGateway,
): Promise<DownloadManifestEntry[]> {
  const uploadsRepo = requireDownloadUploadsRepo(deps)
  const download = await uploadingDownload(deps, claims, input.downloadId)
  const uploadModes = new Set(input.uploadModes)
  // [spec: storages/parts-in-order-node-outdated]
  if (gateway.uploadMode === 'sequential' && !uploadModes.has('sequential')) {
    throw new ResourceConflictError(
      `This download node is too old to upload to the ${storage.name} storage, which takes the parts of a file only in order; update the download node and retry the download.`,
    )
  }
  const needsPartHashState = gateway.needsPartHashState?.(config) === true
  // [spec: upload-lines/pipeline] [spec: upload-lines/fallback]
  async function startWindow(record: DownloadUploadRecord, session: DownloadUploadSession) {
    const region = pipelineRegion(config.kind, record)
    if (!region || !deps.driveRelay || session.uploadMode !== 'sequential') return session
    const held = new Set(session.uploadedParts?.map((part) => part.partNumber))
    let part = 1
    while (held.has(part)) part++
    if (part > record.partCount || held.size !== part - 1) return session
    const open = deps.driveRelay(region, {
      session: await hashSecret(record.providerUploadId),
      part,
      expiresAt: record.expiresAt,
    })
    const response = await open('https://upload.internal/start', { method: 'POST' })
    if (!response.ok) throw new ResourceUnavailableError('The upload line could not start.')
    delete session.uploadMode
    return session
  }
  const sources = new Set(input.files.map((file) => normalizePath(file.path) ?? file.path))
  if (sources.size !== input.files.length) throw new ResourceConflictError('Duplicate file in upload manifest.')
  const directories = config.options.directories
  const work = await archiveSubject(deps.mediaKinds.acquisition, deps, download, directories)
  const { placements, leftOut } = planArchive(input.files, work, directories)
  await deps.downloadsRepo.recordLeftOutFiles(download.id, leftOut)
  if (placements.length === 0) {
    await failDownloadOnRefusal(deps, download, leftOut)
    throw new NoMatchingFilesError(leftOut)
  }
  const ticketed = input.uploadTicket
    ? await redeemRapidUploadTicket(credentialsSecret, claims.storageId, config, gateway, input.uploadTicket)
    : null
  const entries: DownloadManifestEntry[] = []
  for (const placement of placements) {
    let digests: DriveHashes | undefined
    let content: (string | string[] | undefined)[] | undefined
    if (gateway.digests) {
      const supplied = placement.digests
      if (!supplied)
        throw new ResourceConflictError('This storage requires file digests. Update the download node and retry.')
      digests = supplied
      content = gateway.digests.algorithms.map((algorithm) => supplied[algorithm])
    }
    const partSizeBytes = normalizePartSize(input.partSizeBytes, placement.sizeBytes)
    const idempotencyKey = await archivedFileKey(placement)
    const requestHash = await hashSecret(
      JSON.stringify({
        sizeBytes: placement.sizeBytes,
        fileIdx: placement.fileIdx,
        fileCount: placements.length,
        content,
      }),
    )
    const objectKey = archivedObjectKey(config, placement)
    const existing = await uploadsRepo.findByIdempotency(download.id, idempotencyKey)
    // [spec: downloads/hash-cache/torrents/torrent-partly-saved]
    const lookedUp = existing?.requestHash === LOOKED_UP_REQUEST ? existing : null
    if (lookedUp?.status === 'completed') {
      entries.push({ sourcePath: placement.sourcePath, upload: toSession(lookedUp, []) })
      continue
    }
    // [spec: downloads/hash-cache/torrents/torrent-saved-unnoticed]
    if (lookedUp) {
      const { storageId, objectKey, totalBytes: sizeBytes } = lookedUp
      await removeSavedFile(deps, credentialsSecret, { storageId, objectKey, sizeBytes })
    } else if (existing) {
      if (existing.requestHash !== requestHash || existing.objectKey !== objectKey) throw new IdempotencyConflictError()
      // [spec: downloads/tasks/pause/pause-while-uploading]
      if (existing.status !== 'canceled') {
        if (existing.status !== 'open' || gateway.uploadMode !== 'sequential') {
          entries.push({
            sourcePath: placement.sourcePath,
            upload: await resumeSession(gateway, config, existing, claims, undefined, needsPartHashState),
          })
          continue
        }
        // [spec: storages/parts-in-order-resumed]
        const uploaded = uploadModes.has(RESUME_PARTS_MODE)
          ? gateway.relayPart
            ? existing.completedParts
            : await gateway.listUploadedParts?.(config, { objectKey, providerUploadId: existing.providerUploadId })
          : null
        if (uploaded) {
          entries.push({
            sourcePath: placement.sourcePath,
            upload: await startWindow(
              existing,
              await resumeSession(gateway, config, existing, claims, uploaded, needsPartHashState),
            ),
          })
          continue
        }
        // [spec: storages/parts-in-order-restarted]
        await gateway.abortMultipartUpload(config, {
          objectKey: existing.objectKey,
          providerUploadId: existing.providerUploadId,
        })
      }
    }

    const contentHash =
      ticketed && placement.contentHash ? { ...placement.contentHash, seed: ticketed.seed } : undefined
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
          gateway.rangeProof &&
          digests &&
          !digests.proof &&
          error.start >= 0 &&
          error.end >= error.start &&
          error.end < placement.sizeBytes
        ) {
          throw new ManifestProofRequired({
            path: placement.sourcePath,
            key: error.key,
            start: error.start,
            end: error.end,
            ...(error.secondStart === undefined ? {} : { secondStart: error.secondStart }),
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
      uploadRoute: config.options.uploadRoute ?? 'direct',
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
        requestHash,
        objectKey,
        fileName: record.fileName,
        contentType: record.contentType,
        fileCount: record.fileCount,
        partSizeBytes: record.partSizeBytes,
        partCount: record.partCount,
        completedParts: record.completedParts,
        uploadRoute: record.uploadRoute,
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
      if (raced?.requestHash === LOOKED_UP_REQUEST) {
        throw new ResourceUnavailableError('A file of this download is still being saved. Try again.')
      }
      if (!raced || raced.requestHash !== requestHash || raced.objectKey !== objectKey)
        throw new IdempotencyConflictError()
      entries.push({
        sourcePath: placement.sourcePath,
        upload: await startWindow(
          raced,
          await resumeSession(gateway, config, raced, claims, undefined, needsPartHashState),
        ),
      })
      continue
    }
    if (isInstant) {
      await publishArchivedFile(deps, download, record)
      entries.push({ sourcePath: placement.sourcePath, upload: toSession(record, []) })
      continue
    }
    const session = created.initialParts
      ? toSession(
          record,
          await routeGrants(config, claims, record, created.initialParts.slice(0, MAX_INITIAL_GRANTS)),
          gateway,
          needsPartHashState,
        )
      : await resumeSession(gateway, config, record, claims, undefined, needsPartHashState)
    entries.push({ sourcePath: placement.sourcePath, upload: await startWindow(record, session) })
  }

  const current = await uploadingDownload(deps, claims, download.id)
  if (entries.some(({ upload }) => upload.status === 'open')) {
    // [spec: downloads/tasks/pause/pause-while-saving]
    if (!isSuspended(current.status)) {
      await deps.downloadsRepo.update(claims.userId, current.id, current.updatedAt, {
        status: 'running',
        stage: 'uploading',
        totalBytes: placements.reduce((sum, placement) => sum + placement.sizeBytes, 0),
        resultName: current.resultName ?? placements[0].fileName,
      })
    }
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
  uploaded = gateway.relayPart ? upload.completedParts : undefined,
  needsPartHashState = false,
): Promise<DownloadUploadSession> {
  if (upload.status !== 'open') return toSession(upload, [])
  const held = new Set(uploaded?.map((part) => part.partNumber))
  const missing: number[] = []
  if (needsPartHashState) {
    if (!held.has(1)) missing.push(1)
  } else {
    for (let number = 1; number <= upload.partCount && missing.length < MAX_INITIAL_GRANTS; number++) {
      if (!held.has(number)) missing.push(number)
    }
  }
  const parts = missing.length ? await presignPartBatch(gateway, config, claims, upload, missing) : []
  const session = toSession(upload, parts, gateway, needsPartHashState)
  if (uploaded) session.uploadedParts = uploaded.filter((part) => part.partNumber <= upload.partCount)
  return session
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
  sha1States?: string[],
): Promise<{ uploadId: string; grants: DownloadUploadPartGrant[] }> {
  const { download, upload } = await loadScopedUpload(deps, claims, downloadId, uploadId)
  if (ENDED_STATUSES.includes(download.status) || upload.expiresAt <= Date.now())
    throw new ResourceConflictError('The download or upload session has ended.')
  if (upload.status !== 'open') {
    throw new ResourceConflictError(`Cannot issue part grants for a ${upload.status} upload session.`)
  }
  const stateByPart = new Map<number, string>()
  if (sha1States) {
    for (const [index, partNumber] of partNumbers.entries()) stateByPart.set(partNumber, sha1States[index])
  }
  const uniqueParts = [...new Set(partNumbers)].sort((a, b) => a - b)
  for (const partNumber of uniqueParts) {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > upload.partCount) {
      throw new ResourceConflictError(`Part number ${partNumber} is out of range (1..${upload.partCount}).`)
    }
  }
  const { record: storage, config } = await resolveStorageConfig(deps, credentialsSecret, upload.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  if (gateway.needsPartHashState?.(config)) {
    for (const partNumber of uniqueParts) {
      if (partNumber > 1 && !stateByPart.get(partNumber)) {
        throw new ResourceConflictError(
          `This download node is too old to upload large files to the ${storage.name} storage; update the download node and retry the download.`,
        )
      }
    }
  }
  const alignedStates = sha1States ? uniqueParts.map((partNumber) => stateByPart.get(partNumber) ?? '') : undefined
  const grants = await presignPartBatch(gateway, config, claims, upload, uniqueParts, alignedStates)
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

  if (ENDED_STATUSES.includes(download.status)) throw new ResourceConflictError('The download has ended.')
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
  const download = await scopedDownload(deps, claims, downloadId)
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
  sha1States?: string[],
): Promise<DownloadUploadPartGrant[]> {
  if (gateway.relayPart) return relayGrants(gateway, config, claims, upload, partNumbers)
  const grants = gateway.presignUploadParts
    ? await gateway.presignUploadParts(config, {
        objectKey: upload.objectKey,
        providerUploadId: upload.providerUploadId,
        partNumbers,
        partSizeBytes: upload.partSizeBytes,
        totalBytes: upload.totalBytes,
        expiresInSeconds: DEFAULT_GRANT_TTL_SECONDS,
        ...(sha1States ? { sha1States } : {}),
      })
    : await Promise.all(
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
  return routeGrants(config, claims, upload, grants)
}

function normalizePartSize(requested: number | undefined, totalBytes: number): number {
  if (requested === undefined) return Math.min(DEFAULT_PART_SIZE_BYTES, Math.max(1, totalBytes))
  return Math.max(1, Math.min(MAX_PART_SIZE_BYTES, Math.trunc(requested)))
}

function requireStorageGateway(deps: Deps, kind: StorageKind) {
  const gateway = deps.storageGateways?.[kind]
  if (!gateway) throw new ResourceUnavailableError('Storage gateway is not configured.')
  return gateway
}

function toSession(
  record: DownloadUploadRecord,
  parts?: DownloadUploadPartGrant[],
  gateway?: Pick<StorageGateway, 'uploadMode'>,
  needsPartHashState = false,
): DownloadUploadSession {
  const open = record.status === 'open'
  const resumable = gateway?.uploadMode === 'content_range' && open
  const sequential = gateway?.uploadMode === 'sequential' && open
  return {
    id: record.id,
    downloadId: record.downloadId,
    storageId: record.storageId,
    objectKey: displayPath(record.objectKey),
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
    ...(needsPartHashState && open ? { partHashState: 'sha1' as const } : {}),
  }
}
