import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceUnavailableError, StaleWriteError } from '@server/kernel/errors'
import {
  libraryRoot,
  requireStorageGateway,
  resolveStorageConfig,
  type ShareFile,
  stripShareLinkPasscode,
} from '@server/modules/storage'
import { isShareRelease } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, LeftOutFile, WantedEpisodes } from '@shared/types/acquisition'
import type { ShareTransferRecord } from '../ports'
import type { ArchivePlacement, DownloadedFile } from './archive'
import { normalizePath, planArchive } from './archive'
import type { Deps } from './deps'
import { downloadArchivedOf } from './download-events'
import { describeFake, fakeAmong, refusedOnceSaved } from './fake-films'
import { archiveSubject } from './kinds'
import { rejectSavedFiles } from './looked-up-copy'
import { releaseKey, rememberFake } from './release-refusals'

/** [spec: requests/share-falls-back] */
export class ShareTransferError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ShareTransferError'
  }
}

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

export class ShareTransferUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ShareTransferUnavailableError'
  }
}

export interface ShareTransferInput {
  requestId: string | null
  indexerId: string | null
  mediaKey: string
  release: IndexerSearchItem
  targetStorageId: string
  /** [spec: requests/season-share-episodes] */
  episodes?: WantedEpisodes
  acceptsShortFilm?: boolean
}

export interface ShareTransferResult {
  transferId: string
  episodeNumbers?: number[]
}

export async function transferShareRelease(
  deps: Deps,
  credentialsSecret: string,
  input: ShareTransferInput,
): Promise<ShareTransferResult> {
  const repo = requireShareTransfersRepo(deps)
  const { config } = await resolveStorageConfig(deps, credentialsSecret, input.targetStorageId)
  const gateway = requireStorageGateway(deps, config.kind)
  if (!gateway.listShareFiles || !gateway.transferShare) {
    throw new ShareTransferUnavailableError(`A ${config.kind} storage cannot transfer shares.`)
  }
  const release = input.release
  if (!isShareRelease(release) || !release.downloadUrl) throw new ShareTransferError('The release is not a share.')
  const { url: shareUrl, passcode: embedded } = stripShareLinkPasscode(release.downloadUrl)
  const passcode = release.passcode?.trim() || embedded || null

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
    }
  }
  const storedUpdatedAt = record.updatedAt
  if (record.status === 'failed') {
    const resumed = await repo.resume(record.id, record.updatedAt)
    if (resumed) record = resumed
  }

  let files: ShareFile[]
  try {
    files = await gateway.listShareFiles(config, { url: shareUrl, ...(passcode ? { passcode } : {}) })
  } catch (error) {
    if (error instanceof ShareTransferError || error instanceof ShareTransferUnavailableError) throw error
    await repo.fail(record.id, 'share-unreadable', record.updatedAt)
    throw new ShareTransferError('The share could not be read.', { cause: error })
  }
  const work = await archiveSubject(
    deps.mediaKinds.acquisition,
    deps,
    {
      id: record.id,
      resourceKey: input.mediaKey,
      spec: { title: release.title, acceptsShortFilm: input.acceptsShortFilm, ...(episodes ? { episodes } : {}) },
    },
    config.options.directories,
  )
  const downloaded: DownloadedFile[] = files.map((file, fileIdx) => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    fileIdx,
  }))
  const { placements } = planArchive(downloaded, work, config.options.directories)
  if (placements.length === 0) {
    await repo.fail(record.id, 'no-matching-files', record.updatedAt)
    throw new ShareTransferError('No files in this share match the requested work.')
  }

  const prefix = libraryRoot(config)
  const byPath = new Map(files.map((file) => [normalizePath(file.path) ?? file.path, file]))
  let progress = { ...record.progress }
  let updatedAt = record.updatedAt
  const copy = async (source: ShareFile, targetKey: string) => {
    const stored = progress[targetKey]
    const previous =
      stored?.phase === 'saving' && typeof stored.at !== 'number' ? { ...stored, at: storedUpdatedAt } : stored
    return gateway.transferShare?.(config, {
      url: shareUrl,
      ...(passcode ? { passcode } : {}),
      source,
      targetKey,
      previous,
      checkpoint: async (next) => {
        const entry = next.phase === 'saving' ? { ...next, at: Date.now() } : next
        progress = { ...progress, [targetKey]: entry }
        const saved = await repo.saveProgress(record.id, progress, updatedAt)
        if (!saved) throw new StaleWriteError()
        updatedAt = saved.updatedAt
      },
    })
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
    let lastFailure: unknown
    for (const placement of placements) {
      const targetKey = [prefix, placement.path].filter(Boolean).join('/')
      const source = byPath.get(placement.sourcePath)
      if (progress[targetKey]?.phase !== 'verified') {
        if (!source) {
          missed = true
          continue
        }
        try {
          await copy(source, targetKey)
        } catch (error) {
          if (error instanceof StaleWriteError || error instanceof ShareTransferUnavailableError) throw error
          missed = true
          lastFailure = error
          continue
        }
      }
      await file(placement, targetKey)
      if (placement.episodeNumber !== undefined) done.push(placement.episodeNumber)
    }
    if (missed) {
      const detail = failureDetail(lastFailure)
      await repo.fail(record.id, 'transfer-failed', updatedAt, detail)
      logFailure(record, detail)
      if (done.length === 0) throw new ShareTransferError('The share transfer failed.')
    } else if (!(await repo.complete(record.id, Date.now(), updatedAt))) throw new StaleWriteError()
    return { transferId: record.id, episodeNumbers: done }
  }

  for (const placement of placements) {
    const source = byPath.get(placement.sourcePath)
    if (!source) {
      await repo.fail(record.id, 'file-missing', updatedAt)
      throw new ShareTransferError('The share no longer lists a file it was to transfer.')
    }
    const targetKey = [prefix, placement.path].filter(Boolean).join('/')
    try {
      await copy(source, targetKey)
    } catch (error) {
      if (
        error instanceof ShareTransferError ||
        error instanceof ShareTransferUnavailableError ||
        error instanceof StaleWriteError
      )
        throw error
      const detail = failureDetail(error)
      await repo.fail(record.id, 'transfer-failed', updatedAt, detail)
      logFailure(record, detail)
      throw new ShareTransferError('The share transfer failed.', { cause: error })
    }
  }

  if (!record.filedAt) {
    const keyOf = (placement: ArchivePlacement) => [prefix, placement.path].filter(Boolean).join('/')
    const { directories } = config.options
    const refused = await refusedOnceSaved({ gateway, config, work, placements, directories, keyOf })
    if (refused) {
      const saved = Object.entries(progress).flatMap(([objectKey, entry]) =>
        entry.phase === 'saving' ? [] : [{ storageId: input.targetStorageId, objectKey, fileId: entry.id }],
      )
      if (await rejectSavedFiles(deps, gateway, saved)) {
        const cleared = await repo.saveProgress(record.id, {}, updatedAt)
        if (!cleared) throw new StaleWriteError()
        updatedAt = cleared.updatedAt
      }
      throw await fakeShare(deps, { ...record, updatedAt }, release, refused)
    }
    for (const placement of placements) await file(placement, [prefix, placement.path].filter(Boolean).join('/'))
    const completed = await repo.complete(record.id, Date.now(), updatedAt)
    if (!completed) throw new StaleWriteError()
  }

  return { transferId: record.id }
}

// [spec: downloads/tasks/archive/fake-film-saved-by-drive]
export async function fakeShare(
  deps: Deps,
  record: ShareTransferRecord,
  release: IndexerSearchItem,
  leftOut: LeftOutFile[],
): Promise<ShareTransferError> {
  const fake = fakeAmong(leftOut)
  if (fake) await rememberFake(deps, { mediaKey: record.mediaKey, releaseKey: releaseKey(release), fake })
  const detail = fake ? describeFake(fake) : null
  await requireShareTransfersRepo(deps).fail(record.id, 'far-shorter-than-film', record.updatedAt, detail)
  return new ShareTransferError(detail ?? 'The film is probably a fake.')
}

function failureDetail(error: unknown): string | null {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const message = current.message.trim()
    if (message && message !== parts.at(-1)) parts.push(message)
    current = current.cause
  }
  if (parts.length === 0) return null
  const text = parts.join(' — ')
  return text.length > 500 ? text.slice(0, 500) : text
}

function logFailure(record: ShareTransferRecord, detail: string | null) {
  console.warn(
    JSON.stringify({
      event: 'share_transfer.failed',
      transferId: record.id,
      storageId: record.storageId,
      reason: 'transfer-failed',
      detail,
    }),
  )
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

function requireShareTransfersRepo(deps: Deps): NonNullable<Deps['shareTransfersRepo']> {
  if (!deps.shareTransfersRepo) throw new ResourceUnavailableError('Share transfers are not configured.')
  return deps.shareTransfersRepo
}
