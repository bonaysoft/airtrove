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

export interface StorageLabel {
  name: string
  kind: StorageKind
  bucket: string
  options: { folderPath?: string }
}

export function pathInStorage(storage: StorageLabel, key: string): string {
  const { folderId, path } = splitLibraryKey(key)
  const chosen = storage.bucket.trim() || 'root'
  const inChosenFolder = storage.kind === 'google_drive' && (folderId === null || folderId === chosen)
  const folder = inChosenFolder ? storage.options.folderPath?.replaceAll(' / ', '/') : undefined
  const name = storage.name.replace(/[/\\]+/gu, '-')
  return `/${[name, folder, path.replace(/^\/+/u, '')].filter(Boolean).join('/')}`
}

export function displayPath(key: string): string {
  return splitLibraryKey(key).path
}
