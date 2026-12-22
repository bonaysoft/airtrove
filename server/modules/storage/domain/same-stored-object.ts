import type { StorageKind } from '@shared/types/storage'
import { splitLibraryKey } from './library-root'

export interface StoredObjectLocation {
  kind: StorageKind
  bucket: string
  key: string
}

export function sameStoredObject(a: StoredObjectLocation, b: StoredObjectLocation): boolean {
  const aKey = stripLeadingSlashes(a.key)
  const bKey = stripLeadingSlashes(b.key)
  if (a.kind !== 'google_drive' || b.kind !== 'google_drive') {
    if (a.bucket === b.bucket) return aKey === bKey
    return false
  }
  const aSplit = splitLibraryKey(aKey)
  const bSplit = splitLibraryKey(bKey)
  const aFolder = aSplit.folderId ?? folderOfBucket(a.bucket)
  const bFolder = bSplit.folderId ?? folderOfBucket(b.bucket)
  if (aFolder === bFolder) return aSplit.path === bSplit.path
  return nestedKey(aSplit.path, bSplit.path) || nestedKey(bSplit.path, aSplit.path)
}

function stripLeadingSlashes(key: string): string {
  return key.replace(/^\/+/u, '')
}

function folderOfBucket(bucket: string): string {
  return bucket.trim() || 'root'
}

function nestedKey(longer: string, shorter: string): boolean {
  return longer.length > shorter.length && longer.endsWith(`/${shorter}`)
}
