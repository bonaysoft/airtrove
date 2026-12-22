import type { StorageKind } from '@shared/types/storage'

export interface LibraryRootInput {
  kind: StorageKind
  bucket: string
  prefix: string | null
}

const MARKER = 'folder-id:'

export function libraryRoot({ kind, bucket, prefix }: LibraryRootInput): string {
  const trimmed = prefix?.replace(/^\/+|\/+$/gu, '') ?? ''
  if (kind !== 'google_drive') return trimmed
  const root = `${MARKER}${bucket.trim() || 'root'}`
  return trimmed ? `${root}/${trimmed}` : root
}

export function splitLibraryKey(key: string): { folderId: string | null; path: string } {
  const slash = key.indexOf('/')
  const first = slash === -1 ? key : key.slice(0, slash)
  if (!first.startsWith(MARKER)) return { folderId: null, path: key }
  const folderId = first.slice(MARKER.length)
  if (!folderId) return { folderId: null, path: key }
  return { folderId, path: slash === -1 ? '' : key.slice(slash + 1) }
}

export function displayPath(key: string): string {
  return splitLibraryKey(key).path
}
