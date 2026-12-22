import type { StorageKind } from '@shared/types/storage'

export interface StoredObjectLocation {
  kind: StorageKind
  bucket: string
  key: string
}

export function sameStoredObject(a: StoredObjectLocation, b: StoredObjectLocation): boolean {
  const aKey = stripLeadingSlashes(a.key)
  const bKey = stripLeadingSlashes(b.key)
  if (a.bucket === b.bucket) return aKey === bKey
  if (a.kind !== 'google_drive' || b.kind !== 'google_drive') return false
  return nestedKey(aKey, bKey) || nestedKey(bKey, aKey)
}

function stripLeadingSlashes(key: string): string {
  return key.replace(/^\/+/u, '')
}

function nestedKey(longer: string, shorter: string): boolean {
  return longer.length > shorter.length && longer.endsWith(`/${shorter}`)
}
