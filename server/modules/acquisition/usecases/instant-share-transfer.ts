import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceUnavailableError, StaleWriteError } from '@server/kernel/errors'
import {
  type ContentDigest,
  type CopyProgress,
  instantTransferFromDigest,
  requireStorageGateway,
  resolveStorageConfig,
  type ShareFile,
} from '@server/modules/storage'
import { isShareRelease } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, WantedEpisodes } from '@shared/types/acquisition'
import type { ArchivePlacement, DownloadedFile } from './archive'
import { normalizePath, planArchive } from './archive'
import type { Deps } from './deps'
import { downloadArchivedOf } from './download-events'
import { archiveSubject } from './kinds'
import { ShareTransferError, type ShareTransferResult, ShareTransferUnavailableError } from './share-transfer'

/** [spec: requests/cross-disk-instant-partial-miss] */
export class ShareTransferPartialError extends Error {
  constructor(
    readonly transferId: string,
    message: string,
  ) {
    super(message)
    this.name = 'ShareTransferPartialError'
  }
}

export interface InstantShareTransferInput {
  requestId: string | null
  indexerId: string | null
  mediaKey: string
  release: IndexerSearchItem
  targetStorageId: string
  sourceStorageId: string
  /** [spec: requests/season-share-episodes] */
  episodes?: WantedEpisodes
}

// [spec: requests/cross-disk-instant]
export async function instantTransferShare(
  deps: Deps,
  credentialsSecret: string,
  input: InstantShareTransferInput,
): Promise<ShareTransferResult | null> {
  const repo = requireShareTransfersRepo(deps)
  const release = input.release
  const shareUrl = release.downloadUrl
  if (!isShareRelease(release) || !shareUrl) throw new ShareTransferError('The release is not a share.')
  const passcode = release.passcode ?? null

  const target = await resolveStorageConfig(deps, credentialsSecret, input.targetStorageId)
  if (!requireStorageGateway(deps, target.config.kind).digests) {
    throw new ShareTransferUnavailableError(`A ${target.config.kind} storage cannot reuse content by digest.`)
  }
  const source = await resolveStorageConfig(deps, credentialsSecret, input.sourceStorageId)
  const sourceGateway = requireStorageGateway(deps, source.config.kind)
  if (!sourceGateway.listShareFiles) {
    throw new ShareTransferUnavailableError(`A ${source.config.kind} storage cannot read shares.`)
  }

  const episodes = input.episodes
  let record = await repo.findForRelease(input.requestId, release.id, input.targetStorageId)
  if (record?.status === 'completed' && !episodes) return { transferId: record.id }
  if (!record) {
    const now = Date.now()
    record = {
      id: generateUuidV7(now),
      requestId: input.requestId,
      indexerId: input.indexerId,
      storageId: input.targetStorageId,
      mediaKey: input.mediaKey,
      category: null,
      releaseId: release.id,
      releaseTitle: release.title,
      shareUrl,
      passcode,
      status: 'transferring',
      error: null,
      progress: {},
      filedAt: null,
      createdAt: now,
      updatedAt: now,
    }
    if (!(await repo.create(record))) {
      record = await repo.findForRelease(input.requestId, release.id, input.targetStorageId)
      if (!record) throw new ShareTransferError('The transfer could not be recorded.')
      if (record.status === 'completed' && !episodes) return { transferId: record.id }
    }
  }
  if (record.status === 'failed') {
    const resumed = await repo.resume(record.id, record.updatedAt)
    if (resumed) record = resumed
  }

  let files: Awaited<ReturnType<NonNullable<typeof sourceGateway.listShareFiles>>>
  try {
    files = await sourceGateway.listShareFiles(source.config, { url: shareUrl, ...(passcode ? { passcode } : {}) })
  } catch (error) {
    if (error instanceof ShareTransferError || error instanceof ShareTransferUnavailableError) throw error
    await repo.fail(record.id, 'share-unreadable', record.updatedAt)
    throw new ShareTransferError('The share could not be read.', { cause: error })
  }
  const work = await archiveSubject(
    deps.mediaKinds.acquisition,
    deps,
    { id: record.id, resourceKey: input.mediaKey, spec: { title: release.title, ...(episodes ? { episodes } : {}) } },
    target.config.options.directories,
  )
  const downloaded: DownloadedFile[] = files.map((file, fileIdx) => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    fileIdx,
  }))
  const { placements } = planArchive(downloaded, work, target.config.options.directories)
  if (placements.length === 0) {
    await repo.fail(record.id, 'no-matching-files', record.updatedAt)
    throw new ShareTransferError('No files in this share match the requested work.')
  }

  const prefix = target.config.prefix?.replace(/^\/+|\/+$/gu, '')
  const byPath = new Map(files.map((file) => [normalizePath(file.path) ?? file.path, file]))
  let progress = { ...record.progress }
  let updatedAt = record.updatedAt

  // [spec: requests/cross-disk-instant-refused]
  const reuse = async (digestInput: Parameters<typeof instantTransferFromDigest>[2]) => {
    try {
      return await instantTransferFromDigest(deps, credentialsSecret, digestInput)
    } catch (error) {
      if (error instanceof StaleWriteError) throw error
      await repo.fail(record.id, 'transfer-failed', updatedAt)
      if (hasConfirmedPart(progress))
        throw new ShareTransferPartialError(record.id, 'The target drive refused part of the transfer.')
      throw new ShareTransferError('The target drive refused the transfer.', { cause: error })
    }
  }

  const file = (placement: ArchivePlacement, targetKey: string) =>
    deps.events.publish(
      downloadArchivedOf(
        archivedFile(record.id, input.mediaKey, release.title, input.targetStorageId, placement, targetKey),
      ),
    )

  // [spec: requests/season-share-episodes]
  if (episodes) {
    const done: number[] = []
    let missed = false
    for (const placement of placements) {
      const targetKey = [prefix, placement.path].filter(Boolean).join('/')
      if (progress[targetKey]?.phase !== 'verified') {
        const digest = byPath.get(placement.sourcePath)?.digest
        const outcome = digest
          ? await reuse({
              storageId: input.targetStorageId,
              objectKey: targetKey,
              fileName: placement.fileName,
              contentType: placement.contentType,
              sizeBytes: placement.sizeBytes,
              digest,
            })
          : null
        if (outcome?.kind !== 'hit') {
          missed = true
          continue
        }
        progress = { ...progress, [targetKey]: { phase: 'verified', id: outcome.resultEtag ?? targetKey } }
        const saved = await repo.saveProgress(record.id, progress, updatedAt)
        if (!saved) throw new StaleWriteError()
        updatedAt = saved.updatedAt
      }
      await file(placement, targetKey)
      if (placement.episodeNumber !== undefined) done.push(placement.episodeNumber)
    }
    if (missed) {
      await repo.fail(record.id, 'not-on-target', updatedAt)
      if (done.length === 0) return null
    } else if (!(await repo.complete(record.id, Date.now(), updatedAt))) throw new StaleWriteError()
    return { transferId: record.id, episodeNumbers: done }
  }

  // [spec: requests/cross-disk-instant-partial-miss]
  const pending: Array<{
    placement: ArchivePlacement
    sourceFile: ShareFile
    targetKey: string
    digest: ContentDigest
  }> = []
  for (const placement of placements) {
    const targetKey = [prefix, placement.path].filter(Boolean).join('/')
    const confirmed = progress[targetKey]
    if (confirmed && confirmed.phase !== 'saving') continue
    const sourceFile = byPath.get(placement.sourcePath)
    if (!sourceFile) {
      await repo.fail(record.id, 'file-missing', updatedAt)
      if (hasConfirmedPart(progress))
        throw new ShareTransferPartialError(record.id, 'The share no longer lists a file it was to transfer.')
      throw new ShareTransferError('The share no longer lists a file it was to transfer.')
    }
    const digest = sourceFile.digest
    if (!digest) {
      await repo.fail(record.id, 'no-digest', updatedAt)
      if (hasConfirmedPart(progress))
        throw new ShareTransferPartialError(record.id, 'The source share reports no digest for this file.')
      return null
    }
    pending.push({ placement, sourceFile, targetKey, digest })
  }

  for (const { placement, sourceFile, targetKey, digest } of pending) {
    const outcome = await reuse({
      storageId: input.targetStorageId,
      objectKey: targetKey,
      fileName: placement.fileName,
      contentType: placement.contentType,
      sizeBytes: sourceFile.sizeBytes,
      digest,
    })
    if (outcome.kind !== 'hit') {
      await repo.fail(record.id, 'not-on-target', updatedAt)
      if (hasConfirmedPart(progress))
        throw new ShareTransferPartialError(record.id, 'The target drive does not hold this content.')
      return null
    }
    progress = { ...progress, [targetKey]: { phase: 'verified', id: outcome.resultEtag ?? targetKey } }
    const saved = await repo.saveProgress(record.id, progress, updatedAt)
    if (!saved) throw new StaleWriteError()
    updatedAt = saved.updatedAt
  }

  if (!record.filedAt) {
    for (const placement of placements) await file(placement, [prefix, placement.path].filter(Boolean).join('/'))
    const completed = await repo.complete(record.id, Date.now(), updatedAt)
    if (!completed) throw new StaleWriteError()
  }

  return { transferId: record.id }
}

function archivedFile(
  transferId: string,
  mediaKey: string,
  releaseTitle: string,
  storageId: string,
  placement: ArchivePlacement,
  objectKey: string,
): ArchivedFile {
  return {
    downloadId: transferId,
    mediaKey,
    releaseTitle,
    infoHash: null,
    storageId,
    objectKey,
    fileName: placement.fileName,
    contentType: placement.contentType,
    sizeBytes: placement.sizeBytes,
    fileIdx: placement.fileIdx,
    category: null,
  }
}

function hasConfirmedPart(progress: Record<string, CopyProgress>): boolean {
  return Object.values(progress).some((entry) => entry.phase === 'saved' || entry.phase === 'verified')
}

function requireShareTransfersRepo(deps: Deps): NonNullable<Deps['shareTransfersRepo']> {
  if (!deps.shareTransfersRepo) throw new ResourceUnavailableError('Share transfers are not configured.')
  return deps.shareTransfersRepo
}
