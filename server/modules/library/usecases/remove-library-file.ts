import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { removeStoredFile, type StorageRecord, sameStoredObject } from '@server/modules/storage'
import type { LibraryFileRecord } from '../ports'
import type { LibraryDeps } from './deps'
import { fileRemoved, removeLibraryFile } from './library-files'

export type StoredObjectChoice = 'keep' | 'delete'

export async function removeLibraryFileWithStoredObject(
  deps: LibraryDeps,
  credentialsSecret: string,
  fileId: string,
  storedObject: StoredObjectChoice,
): Promise<void> {
  if (storedObject === 'keep') return removeLibraryFile(deps, fileId)
  const file = await deps.libraryCatalog.getFile(fileId)
  if (!file) throw new ResourceNotFoundError('Media file not found.')
  const other = await otherStorageHolding(deps, file)
  if (other) {
    throw new ResourceConflictError(
      `The storage ${other.name} also holds this file. Take its library entry out first before deleting the stored file.`,
    )
  }
  await removeStoredFile(deps, credentialsSecret, {
    storageId: file.storageId,
    objectKey: file.key,
    sizeBytes: file.sizeBytes,
  })
  const removed = await deps.libraryCatalog.removeFile(fileId)
  if (!removed) throw new ResourceNotFoundError('Media file not found.')
  await deps.events.publish(fileRemoved({ fileId: removed.id, itemId: removed.itemId }))
}

async function otherStorageHolding(deps: LibraryDeps, file: LibraryFileRecord): Promise<StorageRecord | null> {
  const repo = deps.storagesRepo
  if (!repo) return null
  const current = await repo.get(file.storageId)
  if (!current) return null
  const others: StorageRecord[] = []
  for (let page = 1; ; page += 1) {
    const { items, total } = await repo.list({ page, pageSize: 100 })
    for (const item of items) {
      if (item.id === file.storageId) continue
      if (item.kind !== current.kind || item.endpoint !== current.endpoint) continue
      others.push(item)
    }
    if (items.length === 0 || page * 100 >= total) break
  }
  if (others.length === 0) return null
  const files = await deps.libraryCatalog.filesSharingObject(
    others.map((storage) => storage.id),
    file.key,
  )
  const byId = new Map(others.map((storage) => [storage.id, storage]))
  for (const candidate of files) {
    const storage = byId.get(candidate.storageId)
    if (!storage) continue
    if (
      sameStoredObject(
        { kind: current.kind, bucket: current.bucket, key: file.key },
        { kind: storage.kind, bucket: storage.bucket, key: candidate.key },
      )
    ) {
      return storage
    }
  }
  return null
}
