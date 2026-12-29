import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceUnavailableError, StaleWriteError } from '@server/kernel/errors'
import { canLookUpHashes } from '@server/modules/platform'
import {
  type ContentDigest,
  type CopyProgress,
  copiesLookedUpShares,
  type InstantTransferOutcome,
  instantFromDigests,
  instantTransferFromDigest,
  libraryRoot,
  readShared,
  requireStorageGateway,
  resolveStorageConfig,
  type SavedFile,
  type ShareFile,
  sameAsShare,
  shareLookupKeys,
  stripShareLinkPasscode,
} from '@server/modules/storage'
import { isShareRelease } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, ShareTransferFailure, WantedEpisodes } from '@shared/types/acquisition'
import type { ArchivePlacement, DownloadedFile } from './archive'
import { normalizePath, planArchive } from './archive'
import type { Deps } from './deps'
import { downloadArchivedOf } from './download-events'
import { refusedOnceSaved } from './fake-films'
import { archiveSubject } from './kinds'
import { copyLookedUp, type LookedUpFile, rejectSavedFiles, savedFileRejected } from './looked-up-copy'
import { lookUpShareFile } from './share-lookup'
import {
  fakeShare,
  ShareTransferError,
  ShareTransferPartialError,
  type ShareTransferResult,
  ShareTransferUnavailableError,
} from './share-transfer'

export interface ShareDigestCopyInput {
  requestId: string | null
  indexerId: string | null
  mediaKey: string
  release: IndexerSearchItem
  targetStorageId: string
  sourceStorageId: string
  /** [spec: requests/season-share-episodes] */
  episodes?: WantedEpisodes
  acceptsShortFilm?: boolean
}

/** [spec: requests/cross-disk-instant] [spec: requests/share-digest-trust] */
export async function copyShareByDigests(
  deps: Deps,
  credentialsSecret: string,
  input: ShareDigestCopyInput,
): Promise<ShareTransferResult | null> {
  const repo = requireShareTransfersRepo(deps)
  const release = input.release
  if (!isShareRelease(release) || !release.downloadUrl) throw new ShareTransferError('The release is not a share.')
  const { url: shareUrl, passcode: embedded } = stripShareLinkPasscode(release.downloadUrl)
  const passcode = release.passcode?.trim() || embedded || null
  const share = { url: shareUrl, ...(passcode ? { passcode } : {}) }

  const target = await resolveStorageConfig(deps, credentialsSecret, input.targetStorageId)
  const targetGateway = requireStorageGateway(deps, target.config.kind)
  const targetDigests = targetGateway.digests
  const source = await resolveStorageConfig(deps, credentialsSecret, input.sourceStorageId)
  const sourceGateway = requireStorageGateway(deps, source.config.kind)
  const trusted = new Set(sourceGateway.shareDigests ?? [])
  const direct = instantFromDigests(targetDigests, trusted)
  const looksUp =
    !direct &&
    copiesLookedUpShares(sourceGateway, targetGateway) &&
    Boolean(targetGateway.lookedUpHashes?.(target.config)) &&
    (await canLookUpHashes(deps))
  if (!sourceGateway.listShareFiles || !(direct || looksUp)) {
    throw new ShareTransferUnavailableError(`A ${target.config.kind} storage cannot copy this share by digest.`)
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

  let files: ShareFile[]
  try {
    files = await sourceGateway.listShareFiles(source.config, share)
  } catch (error) {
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

  const prefix = libraryRoot(target.config)
  const keyOf = (placement: ArchivePlacement) => [prefix, placement.path].filter(Boolean).join('/')
  const byPath = new Map(files.map((file) => [normalizePath(file.path) ?? file.path, file]))
  let progress = { ...record.progress }
  let updatedAt = record.updatedAt

  // [spec: requests/share-digest-trust]
  const known = (file: ShareFile): ContentDigest[] =>
    (file.digests ?? []).filter((digest) => trusted.has(digest.algorithm))
  const covered = (file: ShareFile) =>
    instantFromDigests(
      targetDigests,
      known(file).map((digest) => digest.algorithm),
    )
  const wanted = placements.flatMap((placement) => {
    const file = byPath.get(placement.sourcePath)
    const confirmed = progress[keyOf(placement)]
    return file && !covered(file) && (!confirmed || confirmed.phase === 'saving') ? [file] : []
  })
  if (wanted.length > 0 && sourceGateway.readShareDigests) {
    try {
      for (const file of await sourceGateway.readShareDigests(source.config, { ...share, files: wanted })) {
        byPath.set(normalizePath(file.path) ?? file.path, file)
      }
    } catch (error) {
      await repo.fail(record.id, 'share-unreadable', record.updatedAt)
      throw new ShareTransferError('The share could not be read.', { cause: error })
    }
  }

  const transferId = record.id
  const keys = shareLookupKeys(sourceGateway)
  const lookUp = async (file: ShareFile): Promise<LookedUpFile | null> =>
    looksUp ? lookUpShareFile(deps, { transferId, file, keys, target: targetGateway }) : null
  const copy = (
    placement: ArchivePlacement,
    file: ShareFile,
    found: LookedUpFile | null,
  ): Promise<InstantTransferOutcome> => {
    const copied = {
      storageId: input.targetStorageId,
      objectKey: keyOf(placement),
      fileName: placement.fileName,
      contentType: placement.contentType,
      sizeBytes: file.sizeBytes,
    }
    if (!found) return instantTransferFromDigest(deps, credentialsSecret, { ...copied, digests: known(file) })
    const shared = { storageId: input.sourceStorageId, share, file }
    return copyLookedUp(deps, credentialsSecret, {
      ...copied,
      found,
      drive: target.config.kind,
      readSource: readShared(deps, credentialsSecret, shared),
      check: sameAsShare(deps, credentialsSecret, shared),
    })
  }
  const confirm = async (targetKey: string, id: string) => {
    progress = { ...progress, [targetKey]: { phase: 'verified', id } }
    const saved = await repo.saveProgress(record.id, progress, updatedAt)
    if (!saved) throw new StaleWriteError()
    updatedAt = saved.updatedAt
  }
  const file = (placement: ArchivePlacement) =>
    deps.events.publish(
      downloadArchivedOf(
        archivedFile(record.id, input.mediaKey, release.title, input.targetStorageId, placement, keyOf(placement)),
      ),
    )

  // [spec: requests/season-share-episodes]
  if (episodes) {
    const done: number[] = []
    let failure: ShareTransferFailure | null = null
    for (const placement of placements) {
      const targetKey = keyOf(placement)
      if (progress[targetKey]?.phase !== 'verified') {
        const source = byPath.get(placement.sourcePath)
        const isCovered = source !== undefined && covered(source)
        const found = source && !isCovered ? await lookUp(source) : null
        const outcome = source && (isCovered || found) ? await copy(placement, source, found) : null
        if (outcome?.kind !== 'hit') {
          failure = outcome?.kind === 'refused' ? 'refused' : (failure ?? 'not-on-target')
          continue
        }
        await confirm(targetKey, outcome.resultEtag ?? targetKey)
      }
      await file(placement)
      if (placement.episodeNumber !== undefined) done.push(placement.episodeNumber)
    }
    if (failure) {
      await repo.fail(record.id, failure, updatedAt)
      if (done.length === 0) return null
    } else if (!(await repo.complete(record.id, Date.now(), updatedAt))) throw new StaleWriteError()
    return { transferId: record.id, episodeNumbers: done }
  }

  const savedNow = new Map<string, SavedFile>()
  const savedHere = new Map<string, SavedFile>()
  // [spec: downloads/hash-cache/shares/looked-up-part-missing]
  const undoLookedUp = async () => {
    const confirmed = Object.keys(progress).filter((key) => progress[key].phase !== 'saving')
    if (confirmed.length === 0 || !confirmed.every((key) => savedHere.has(key))) return
    for (const saved of savedHere.values()) await deps.events.publish(savedFileRejected(saved))
    const cleared = await repo.saveProgress(record.id, {}, updatedAt)
    if (!cleared) throw new StaleWriteError()
    progress = {}
    updatedAt = cleared.updatedAt
  }
  // [spec: requests/cross-disk-instant-partial-miss]
  const stop = async (reason: ShareTransferFailure, message: string): Promise<null> => {
    await undoLookedUp()
    await repo.fail(record.id, reason, updatedAt)
    if (hasConfirmedPart(progress)) throw new ShareTransferPartialError(record.id, message)
    // [spec: requests/cross-disk-instant-refused]
    if (reason === 'file-missing' || reason === 'refused') throw new ShareTransferError(message)
    return null
  }
  const pending: Array<{ placement: ArchivePlacement; source: ShareFile; found: LookedUpFile | null }> = []
  for (const placement of placements) {
    const confirmed = progress[keyOf(placement)]
    if (confirmed && confirmed.phase !== 'saving') continue
    const source = byPath.get(placement.sourcePath)
    if (!source) return stop('file-missing', 'The share no longer lists a file it was to transfer.')
    const found = covered(source) ? null : await lookUp(source)
    if (!found && !covered(source)) return stop('no-digest', 'The source share gives no digest the target can use.')
    pending.push({ placement, source, found })
  }

  for (const { placement, source, found } of pending) {
    const outcome = await copy(placement, source, found)
    if (outcome.kind === 'refused') return stop('refused', 'The target drive refused the copy.')
    if (outcome.kind === 'miss') return stop('not-on-target', 'The target drive does not hold this content.')
    if (outcome.saved) {
      savedNow.set(keyOf(placement), outcome.saved)
      if (found) savedHere.set(keyOf(placement), outcome.saved)
    }
    await confirm(keyOf(placement), outcome.resultEtag ?? keyOf(placement))
  }

  if (!record.filedAt) {
    const refused = await refusedOnceSaved({
      gateway: targetGateway,
      config: target.config,
      work,
      placements,
      directories: target.config.options.directories,
      keyOf,
    })
    if (refused) {
      if (await rejectSavedFiles(deps, targetGateway, [...savedNow.values()])) {
        const kept = Object.fromEntries(Object.entries(progress).filter(([key]) => !savedNow.has(key)))
        const cleared = await repo.saveProgress(record.id, kept, updatedAt)
        if (!cleared) throw new StaleWriteError()
        updatedAt = cleared.updatedAt
      }
      throw await fakeShare(deps, { ...record, updatedAt }, release, refused)
    }
    for (const placement of placements) await file(placement)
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
