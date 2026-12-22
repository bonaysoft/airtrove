import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { MetadataBusyError, ResourceNotFoundError, ResourceUnavailableError } from '@server/kernel/errors'
import { notify } from '@server/modules/notifications'
import { dispatchJob, enqueueJob, type Job, type JobOutcome, wakeStalledJob } from '@server/modules/platform'
import {
  displayPath,
  libraryRoot,
  requireStorageGateway,
  resolveStorageConfig,
  type StorageConfig,
  type StorageRecord,
  type StoredFile,
  type StoredFilePage,
} from '@server/modules/storage'
import type { StorageScanCollectionType, StorageScanStatus } from '@shared/types/library'
import type { StorageDirectories } from '@shared/types/storage'
import { isLyricsFile, lyricsStem } from '../domain/lyrics'
import type { ScannedFiles } from '../ports'
import type { StorageScanDeps } from './files'
import { locateFile } from './kinds'
import type { ScanMemo } from './kinds/kind'
import { fileRemoved } from './library-files'
import { scanAudio } from './scan-audio'
import { prefetchCandidates, type ScannedFile, scanCandidates } from './scan-candidates'
import { type ListingState, type ScanListing, scanListing } from './scan-listing'
import { keepSongOfMovedFile } from './source-song-identity'

interface StorageScanPayload {
  storageId: string
  mode?: 'incremental' | 'full'
  cancelRequested?: boolean
  finalizing?: boolean
}

interface StorageScanProgress extends ListingState {
  strategy?: 'changes' | 'listing'
  retryAdded?: string[]
  processedCount: number
  skippedCount: number
  foldersVisited?: number
  pendingFolders?: number
  currentFolder?: string
  scope?: string
  cancelled?: boolean
  preview?: StorageScanProgress
  addedCount: number
  updatedCount: number
  failedCount: number
  unidentifiedCount: number
  removedCount: number
  lastError: string | null
}
type StorageScanJob = Job<StorageScanPayload, StorageScanProgress, never>

export interface StorageScanRecord
  extends Omit<StorageScanPayload, 'finalizing'>,
    Omit<StorageScanProgress, keyof ListingState | 'retryAdded' | 'scope' | 'cancelled' | 'preview'> {
  id: string
  status: StorageScanStatus
  createdAt: number
  finishedAt: number | null
}

const NOT_STARTED: StorageScanProgress = {
  cursor: null,
  processedCount: 0,
  skippedCount: 0,
  addedCount: 0,
  updatedCount: 0,
  failedCount: 0,
  unidentifiedCount: 0,
  removedCount: 0,
  lastError: null,
}

const INTERRUPTED_SCAN_ERROR = 'The scan was interrupted too many times. Start another scan.'

function toRecord(job: Job): StorageScanRecord {
  const scan = job as StorageScanJob
  const progress = scan.status === 'running' ? (scan.progress?.preview ?? scan.progress) : scan.progress
  const {
    cursor: _cursor,
    checkpoint: _checkpoint,
    delta: _delta,
    retryAdded: _retry,
    scope: _scope,
    cancelled,
    preview: _preview,
    lastError: progressLastError,
    ...counts
  } = { ...NOT_STARTED, ...progress }
  const lastError =
    scan.status === 'failed'
      ? scan.error === 'interrupted'
        ? INTERRUPTED_SCAN_ERROR
        : (scan.error ?? progressLastError)
      : progressLastError
  return {
    id: scan.id,
    storageId: scan.payload.storageId,
    ...counts,
    lastError,
    mode: scan.payload.mode ?? 'incremental',
    cancelRequested: Boolean(scan.payload.cancelRequested && (scan.status === 'queued' || scan.status === 'running')),
    status: scan.status === 'succeeded' ? (cancelled ? 'cancelled' : 'completed') : scan.status,
    createdAt: scan.createdAt,
    finishedAt: scan.finishedAt,
  }
}

export async function createStorageScan(
  deps: StorageScanDeps,
  input: { storageId: string; requestedByUserId: string; mode?: 'incremental' | 'full' },
  now = Date.now(),
): Promise<StorageScanRecord> {
  if (!(await requireStoragesRepo(deps).getEnabled(input.storageId))) {
    throw new ResourceNotFoundError('Storage not found.')
  }
  const { job, created } = await enqueueJob<StorageScanPayload>(
    deps,
    {
      kind: 'storage_scan',
      dedupeKey: input.storageId,
      payload: {
        storageId: input.storageId,
        mode: input.mode ?? 'incremental',
      },
      requestedByUserId: input.requestedByUserId,
    },
    now,
  )
  if (created) {
    try {
      await dispatchJob(deps, job, now)
    } catch (error) {
      await deps.jobsRepo.failQueued(job.id, 'Storage scan could not be queued.', now)
      throw error
    }
  } else {
    await wakeStalledJob(deps, job, now)
  }
  return toRecord(job)
}

export async function cancelStorageScan(deps: StorageScanDeps, id: string, now = Date.now()) {
  const job = await deps.jobsRepo.get(id)
  if (job?.kind !== 'storage_scan') return 'missing'
  const payload = job.payload as StorageScanPayload
  let answer: 'accepted' | 'closed'
  if (payload.cancelRequested) {
    answer = 'accepted'
  } else if (
    payload.finalizing ||
    !(await deps.jobsRepo.replaceActivePayload(id, payload, { ...payload, cancelRequested: true }))
  ) {
    answer = ((await deps.jobsRepo.get(id))?.payload as StorageScanPayload | undefined)?.cancelRequested
      ? 'accepted'
      : 'closed'
  } else {
    answer = 'accepted'
  }
  const current = await deps.jobsRepo.get(id)
  if (current) await wakeStalledJob(deps, current, now)
  return answer
}

async function scanScope(config: StorageRecord) {
  const root = libraryRoot(config)
  const settings = JSON.stringify([
    RECOGNITION_VERSION,
    config.updatedAt,
    config.kind,
    config.endpoint,
    config.bucket,
    config.region,
    root,
    config.options,
  ])
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(settings))), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

const SETTINGS_CHANGED = 'Storage settings changed during the scan. Start another scan.'

const RECOGNITION_VERSION = 3

export async function runStorageScanJob(
  deps: StorageScanDeps,
  credentialsSecret: string,
  job: Job,
  now: () => number = Date.now,
): Promise<JobOutcome> {
  const { id, payload: scan, progress: saved } = job as StorageScanJob
  const progress: StorageScanProgress = { ...NOT_STARTED, ...structuredClone(saved) }
  delete progress.preview
  const retryAdded = new Set(progress.retryAdded)
  delete progress.retryAdded
  const cancel = (): JobOutcome => ({ status: 'succeeded', progress: { ...progress, cursor: null, cancelled: true } })
  if (scan.cancelRequested) return cancel()

  let root: string
  let directories: StorageDirectories | undefined
  let page: StoredFilePage
  let storage: StorageConfig
  let listing: ScanListing
  try {
    const { record, config } = await resolveStorageConfig(deps, credentialsSecret, scan.storageId)
    storage = config
    root = libraryRoot(config)
    directories = config.options.directories
    const scope = await scanScope(record)
    if (progress.scope && progress.scope !== scope) throw new Error(SETTINGS_CHANGED)
    progress.scope = scope
    listing = await scanListing(
      requireStorageGateway(deps, config.kind),
      config,
      deps.libraryCatalog.scanIndex,
      { storageId: scan.storageId, scanId: id, scope, root, full: scan.mode === 'full' },
      progress,
    )
    progress.strategy = listing.reconcile ? 'listing' : 'changes'
    page = listing.page
  } catch (error) {
    if (((await deps.jobsRepo.get(id))?.payload as StorageScanPayload | undefined)?.cancelRequested) return cancel()
    return { status: 'failed', error: errorMessage(error), progress: { ...progress, lastError: errorMessage(error) } }
  }

  const { storageId } = scan
  const catalog = deps.libraryCatalog
  const memo: ScanMemo = new Map()
  const versions = new Map<string, string>()
  const unique = new Set<string>()
  for (const file of page.files) {
    if (file.revision && !unique.has(file.key))
      versions.set(file.key, JSON.stringify([RECOGNITION_VERSION, progress.scope, file.revision, file.sizeBytes]))
    else versions.delete(file.key)
    unique.add(file.key)
  }
  const unchanged =
    scan.mode !== 'full' && versions.size && catalog.markUnchangedSeen
      ? await catalog.markUnchangedSeen(
          storageId,
          Array.from(versions, ([key, revision]) => ({ key, revision })),
          listing.reconcile ? now() : null,
        )
      : new Set<string>()
  const keys = [...unique].filter((key) => !unchanged.has(key))
  const [filed, matches] = await Promise.all([
    catalog.filedPaths(storageId, keys),
    deps.unidentifiedFilesRepo.markListed(storageId, id, keys),
  ])
  for (const file of page.files) {
    const match = matches.get(file.key)
    if (!match || !filed.has(file.key) || !versions.has(file.key)) continue
    if (match.revision !== file.revision || match.sizeBytes !== file.sizeBytes) continue
    if (listing.reconcile) await catalog.markFileSeen(storageId, file.key, now())
    unchanged.add(file.key)
  }
  const files = page.files.filter((file) => !unchanged.has(file.key))
  const replayed = [...unchanged].filter((key) => retryAdded.has(key)).length
  progress.addedCount += replayed
  progress.skippedCount += page.files.length - files.length - replayed
  progress.processedCount += page.files.length - files.length
  if (page.foldersVisited !== undefined) progress.foldersVisited = (progress.foldersVisited ?? 0) + page.foldersVisited
  progress.pendingFolders = page.pendingFolders
  progress.currentFolder = page.currentFolder === undefined ? undefined : displayPath(page.currentFolder)

  const revisions: { key: string; revision: string | null; fileId?: string; updatedAt?: number }[] = []
  let lastReport = now()
  try {
    const sidecars = files.filter((file) => isLyricsFile(file.key)).map((file) => lyricsStem(file.key))
    if (sidecars.length) await deps.trackLyricsRepo.forgetBeside(storageId, sidecars, now())
    await prefetchCandidates(deps, musicFilesIn(deps.scannedFiles, files, root, directories), memo)
    for (let offset = 0; offset < files.length; offset += 4) {
      const batch = files
        .slice(offset, offset + 4)
        .map((file) => ({ file, kind: deps.scannedFiles.classify(file.key, root, directories) }))
      const placements = await Promise.allSettled(
        batch.map(({ file, kind }) =>
          kind === 'other' || kind === 'subtitle'
            ? null
            : locateFile(deps.mediaKinds.library, deps, {
                from: 'scan',
                collectionType: kind,
                path: file.key,
                root,
                directories,
                media: file.media ?? null,
                ...scanAudio(deps, storage, kind, file),
                memo,
              }),
        ),
      )
      for (const placement of placements)
        if (placement.status === 'rejected' && placement.reason instanceof MetadataBusyError) throw placement.reason
      for (const [index, { file, kind }] of batch.entries()) {
        progress.processedCount++
        if (kind === 'other') continue
        const object = { storageId, key: file.key, path: file.key, name: file.name, sizeBytes: file.sizeBytes }
        if (kind === 'subtitle') {
          try {
            await catalog.fileSubtitle(object)
          } catch (error) {
            progress.failedCount++
            progress.lastError = `${displayPath(file.key)}: ${errorMessage(error)}`
          }
          continue
        }
        let unidentified: { reason: 'no_match' | 'failed'; error: string | null }
        try {
          const placement = placements[index]!
          if (placement.status === 'rejected') throw placement.reason
          if (placement.value) {
            const entry = await catalog.file(placement.value, object)
            if (entry.movedFrom) await keepSongOfMovedEntry(deps, entry.movedFrom, entry.itemId)
            if (filed.has(file.key) && !retryAdded.has(file.key)) progress.updatedCount++
            else {
              progress.addedCount++
              retryAdded.add(file.key)
            }
            await deps.unidentifiedFilesRepo.forget(storageId, file.key, now(), matches.get(file.key)?.id)
            const revision = versions.get(file.key)
            if (revision) revisions.push({ key: file.key, revision, fileId: entry.id, updatedAt: entry.updatedAt })
            continue
          }
          unidentified = { reason: 'no_match', error: null }
        } catch (error) {
          if (error instanceof MetadataBusyError) throw error
          progress.failedCount++
          progress.lastError = `${displayPath(file.key)}: ${errorMessage(error)}`
          unidentified = { reason: 'failed', error: errorMessage(error) }
        }
        if (filed.has(file.key)) {
          revisions.push({ key: file.key, revision: null })
          await catalog.markFileSeen(storageId, file.key, now())
          if (unidentified.reason === 'failed') continue
        }
        const match = matches.get(file.key)
        if (
          match &&
          (!filed.has(file.key) ||
            match.sizeBytes !== file.sizeBytes ||
            (match.revision && file.revision && match.revision !== file.revision))
        ) {
          await deps.unidentifiedFilesRepo.forget(storageId, file.key, now(), match.id)
        }
        const recorded = await recordUnidentifiedFile(
          deps,
          memo,
          id,
          storageId,
          kind,
          root,
          directories,
          file,
          unidentified,
          now(),
        )
        if (recorded && unidentified.reason === 'no_match') progress.unidentifiedCount++
      }
      if (job.leaseOwner && now() - lastReport >= 3000) {
        lastReport = now()
        const active = await deps.jobsRepo.reportProgress(
          id,
          job.leaseOwner,
          { ...saved, preview: progress },
          lastReport,
        )
        if (!active) throw new Error('Storage scan lease lost.')
        if ((active.payload as StorageScanPayload).cancelRequested) return cancel()
      }
    }
  } catch (error) {
    if (job.leaseOwner) {
      const active = await deps.jobsRepo.reportProgress(
        id,
        job.leaseOwner,
        { ...NOT_STARTED, ...saved, scope: progress.scope, retryAdded: [...retryAdded] },
        now(),
      )
      if ((active?.payload as StorageScanPayload | undefined)?.cancelRequested) return cancel()
    }
    throw error
  } finally {
    if (revisions.length) await catalog.rememberRevisions?.(storageId, revisions)
  }
  progress.cursor = page.cursor
  if (page.cursor !== null || progress.delta) return { status: 'queued', progress }
  const latest = await requireStoragesRepo(deps).getEnabled(storageId)
  if (!latest || (await scanScope(latest)) !== progress.scope)
    return { status: 'failed', error: SETTINGS_CHANGED, progress: { ...progress, lastError: SETTINGS_CHANGED } }
  if (
    !scan.finalizing &&
    !(await deps.jobsRepo.replaceActivePayload(id, scan, { ...scan, finalizing: true }, job.leaseOwner ?? undefined))
  )
    return cancel()
  try {
    if (listing.reconcile) await forgetFilesTheStorageNoLongerHolds(deps, scan.storageId, job.createdAt, progress)
    await listing.publish?.()
    if (listing.reconcile) await deps.unidentifiedFilesRepo.forgetMissing(storageId, id, job.createdAt, now())
    delete progress.checkpoint
  } catch (error) {
    if (job.leaseOwner)
      await deps.jobsRepo.reportProgress(
        id,
        job.leaseOwner,
        {
          ...NOT_STARTED,
          ...saved,
          scope: progress.scope,
          retryAdded: [...retryAdded],
          removedCount: progress.removedCount,
        },
        now(),
      )
    throw error
  }
  await notify(deps, {
    event: 'storage-scan-finished',
    onceKey: `storage-scan-finished:${id}`,
    payload: {
      path: displayPath(root),
      scan: {
        added: progress.addedCount,
        updated: progress.updatedCount,
        unidentified: progress.unidentifiedCount,
        failed: progress.failedCount,
        removed: progress.removedCount,
      },
    },
  })
  return { status: 'succeeded', progress }
}

function musicFilesIn(
  scannedFiles: ScannedFiles,
  files: readonly StoredFile[],
  root: string,
  directories: StorageDirectories | undefined,
): ScannedFile[] {
  return files.flatMap((file) => {
    if (scannedFiles.classify(file.key, root, directories) !== 'music') return []
    const guess = scannedFiles.read('music', file.key, root, directories)
    return guess ? [{ collectionType: 'music' as const, path: file.key, guess }] : []
  })
}

async function forgetFilesTheStorageNoLongerHolds(
  deps: StorageScanDeps,
  storageId: string,
  scanStartedAt: number,
  progress: StorageScanProgress,
) {
  for (const file of await deps.libraryCatalog.filesOf(storageId)) {
    if (file.updatedAt >= scanStartedAt) continue
    const gone = await deps.libraryCatalog.removeFile(file.id)
    if (!gone) continue
    progress.removedCount++
    await deps.events.publish(fileRemoved({ fileId: gone.id, itemId: gone.itemId }))
  }
}

async function recordUnidentifiedFile(
  deps: StorageScanDeps,
  memo: ScanMemo,
  scanId: string,
  storageId: string,
  collectionType: StorageScanCollectionType,
  root: string,
  directories: StorageDirectories | undefined,
  file: StoredFile,
  unidentified: { reason: 'no_match' | 'failed'; error: string | null },
  now: number,
): Promise<boolean> {
  const guess = deps.scannedFiles.read(collectionType, file.key, root, directories)
  if (!guess) return false
  const guessed = await hasLikelyMatch(deps, memo, { collectionType, path: file.key, guess, root, directories })
  return deps.unidentifiedFilesRepo.record({
    id: generateUuidV7(now),
    scanId,
    storageId,
    objectKey: file.key,
    revision: file.revision ?? null,
    path: file.key,
    name: file.name,
    sizeBytes: file.sizeBytes,
    collectionType,
    status: 'unidentified',
    reason: unidentified.reason,
    error: unidentified.error,
    guess,
    guessed,
    media: file.media ?? null,
    match: null,
    createdAt: now,
    updatedAt: now,
  })
}

async function keepSongOfMovedEntry(deps: StorageScanDeps, fromItemId: string, toItemId: string): Promise<void> {
  try {
    await keepSongOfMovedFile(deps, { fromItemId, toItemId })
  } catch (error) {
    console.error(JSON.stringify({ event: 'scan.song_join_failed', fromItemId, toItemId, error: errorMessage(error) }))
  }
}

async function hasLikelyMatch(deps: StorageScanDeps, memo: ScanMemo, file: ScannedFile): Promise<boolean> {
  try {
    return (await scanCandidates(deps, file, memo)).some((candidate) => candidate.best)
  } catch {
    return false
  }
}

export async function getStorageScan(deps: StorageScanDeps, id: string): Promise<StorageScanRecord | null> {
  const job = await deps.jobsRepo.get(id)
  return job?.kind === 'storage_scan' ? toRecord(job) : null
}

export async function listStorageScans(deps: StorageScanDeps, input: { page: number; pageSize: number }) {
  const { items, total } = await deps.jobsRepo.list({ kind: 'storage_scan', ...input })
  return { items: items.map(toRecord), total }
}

function requireStoragesRepo(deps: StorageScanDeps) {
  if (!deps.storagesRepo) throw new ResourceUnavailableError('Storages repository is not configured.')
  return deps.storagesRepo
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
