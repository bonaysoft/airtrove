import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { type PageQuery, pageWindow } from '@server/kernel/http'
import { libraryRoot } from '@server/modules/storage'
import type { StorageScanFileCandidate, StorageScanFileMatch } from '@shared/types/library'
import { folderOf } from '../domain/scan-path'
import type { StorageScanFileRecord } from '../ports'
import { fileStoredObject, type StorageScanDeps } from './files'
import type { ScanMemo } from './kinds/kind'
import { scanCandidates, scanGroupKey } from './scan-candidates'

export async function listUnidentifiedFiles(
  deps: StorageScanDeps,
  input: { storageId?: string; page: PageQuery },
): Promise<{ items: StorageScanFileRecord[]; total: number; countsByStorage: Record<string, number> }> {
  const filter = { status: 'unidentified', reason: 'no_match' } as const
  const [page, countsByStorage] = await Promise.all([
    deps.unidentifiedFilesRepo.list({ ...filter, storageId: input.storageId, ...pageWindow(input.page) }),
    deps.unidentifiedFilesRepo.countByStorage(filter),
  ])
  return { ...page, countsByStorage }
}

export async function scanFileCandidates(deps: StorageScanDeps, id: string): Promise<StorageScanFileCandidate[]> {
  const file = await requireUnidentified(deps, id)
  const shelf = await bookShelf(deps, file)
  const guess = shelf ? deps.scannedFiles.read('books', file.path, shelf.root, shelf.directories) : file.guess
  return guess ? scanCandidates(deps, { ...file, guess }) : []
}

export async function matchScanFile(
  deps: StorageScanDeps,
  id: string,
  match: StorageScanFileMatch,
  now = Date.now(),
): Promise<StorageScanFileRecord> {
  const file = await requireUnidentified(deps, id)
  const shelf = await bookShelf(deps, file)
  const group = file.collectionType === 'books' && !shelf ? null : scanGroupKey({ ...file, ...shelf })
  const memo: ScanMemo = new Map()
  if (!(await fileMatched(deps, file, match, memo))) {
    throw new ResourceConflictError('The file cannot be filed as that match.')
  }
  if (!(await deps.unidentifiedFilesRepo.resolve(id, { status: 'matched', match, updatedAt: now }))) {
    throw new ResourceConflictError('The file was matched or skipped meanwhile.')
  }
  if (group !== null) {
    const folder = await deps.unidentifiedFilesRepo.inFolder({
      storageId: file.storageId,
      collectionType: file.collectionType,
      folder: folderOf(file.path),
    })
    for (const sibling of folder) {
      if (sibling.id === file.id || scanGroupKey({ ...sibling, ...shelf }) !== group) continue
      const filed = await fileMatched(deps, sibling, match, memo, true).catch(() => null)
      if (filed) await deps.unidentifiedFilesRepo.resolve(sibling.id, { status: 'matched', match, updatedAt: now })
    }
  }
  return { ...file, status: 'matched', match, updatedAt: now }
}

async function bookShelf(deps: StorageScanDeps, file: StorageScanFileRecord) {
  if (file.collectionType !== 'books') return null
  const storage = await deps.storagesRepo?.getEnabled(file.storageId)
  if (!storage) return null
  return { root: libraryRoot(storage), directories: storage.options.directories }
}

function fileMatched(
  deps: StorageScanDeps,
  file: StorageScanFileRecord,
  match: StorageScanFileMatch,
  memo: ScanMemo,
  sibling = false,
) {
  return fileStoredObject(
    deps,
    { from: 'match', match, path: file.path, sibling, memo },
    { storageId: file.storageId, key: file.objectKey, path: file.path, name: file.name, sizeBytes: file.sizeBytes },
  )
}

export async function skipScanFile(
  deps: StorageScanDeps,
  id: string,
  now = Date.now(),
): Promise<StorageScanFileRecord> {
  const file = await requireUnidentified(deps, id)
  if (!(await deps.unidentifiedFilesRepo.resolve(id, { status: 'skipped', match: null, updatedAt: now }))) {
    throw new ResourceConflictError('The file was matched or skipped meanwhile.')
  }
  return { ...file, status: 'skipped', updatedAt: now }
}

async function requireUnidentified(deps: StorageScanDeps, id: string): Promise<StorageScanFileRecord> {
  const file = await deps.unidentifiedFilesRepo.get(id)
  if (!file) throw new ResourceNotFoundError('File not found.')
  if (file.status !== 'unidentified' || file.reason !== 'no_match')
    throw new ResourceConflictError('The file is no longer awaiting a manual match.')
  return file
}
