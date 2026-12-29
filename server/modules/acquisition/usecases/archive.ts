import type { DriveHashes } from '@server/modules/storage'
import { resolveStorageDirectories } from '@shared/download-metadata'
import { normalizeTitle } from '@shared/media-names'
import type { LeftOutFile, LeftOutReason } from '@shared/types/acquisition'
import type { ResolvedStorageDirectories, StorageDirectories } from '@shared/types/storage'

export interface FileTags {
  album?: string
  albumArtist?: string
  artist?: string
  title?: string
  discNumber?: number
  trackNumber?: number
}

export interface DownloadedFile {
  path: string
  sizeBytes: number
  fileIdx: number | null
  contentHash?: { sha1: string; proof: string }
  digests?: DriveHashes
  tags?: FileTags
  durationMs?: number
}

export type FileClass = 'video' | 'audio' | 'book'

export interface ArchiveCandidate extends DownloadedFile {
  contentType: string
}

export interface ArchivePlacement extends ArchiveCandidate {
  sourcePath: string
  fileName: string
  episodeNumber?: number
}

export type Identified =
  | { file: ArchiveCandidate; path: string; position: string; episodeNumber?: number }
  | { file: ArchiveCandidate; reason: LeftOutReason }

export type Refusal = Omit<LeftOutFile, 'path'>

export interface ArchiveWork {
  readonly kind: 'movie' | 'series' | 'album' | 'book' | 'files'
  readonly accept: readonly FileClass[]
  readonly isLengthChecked?: boolean
  readonly duplicates: 'refuse' | 'keep-first' | 'leave-out-all'
  // ! The resolved format wins over the file's own name (a CDN may call an mp3 `.data`).
  readonly resolvedFormat?: { readonly fileClass: FileClass; readonly contentType: string }
  identify(files: ArchiveCandidate[], directories: ResolvedStorageDirectories, fileCount: number): Identified[]
  check?(placed: Array<Extract<Identified, { path: string }>>): Refusal | null
}

export interface ArchivePlan {
  placements: ArchivePlacement[]
  leftOut: LeftOutFile[]
}

const contentTypes: Record<FileClass, Record<string, string>> = {
  video: {
    mkv: 'video/x-matroska',
    mp4: 'video/mp4',
    m4v: 'video/x-m4v',
    avi: 'video/x-msvideo',
    mov: 'video/quicktime',
    ts: 'video/mp2t',
    m2ts: 'video/mp2t',
    wmv: 'video/x-ms-wmv',
    flv: 'video/x-flv',
    webm: 'video/webm',
    iso: 'application/x-iso9660-image',
  },
  audio: {
    flac: 'audio/flac',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    m4b: 'audio/mp4',
    wav: 'audio/wav',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/opus',
    alac: 'audio/mp4',
    ape: 'audio/x-ape',
    wv: 'audio/x-wavpack',
    dsf: 'audio/x-dsf',
  },
  book: {
    epub: 'application/epub+zip',
    pdf: 'application/pdf',
    mobi: 'application/x-mobipocket-ebook',
    azw3: 'application/vnd.amazon.ebook',
    fb2: 'application/x-fictionbook+xml',
    djvu: 'image/vnd.djvu',
    cbz: 'application/vnd.comicbook+zip',
  },
}

const junkDirectories = new Set([
  'sample',
  'samples',
  'trailer',
  'trailers',
  'extras',
  'featurettes',
  'screens',
  'screenshots',
  'proof',
  'bonus',
  '__macosx',
])
const junkNameToken = /(?:^|[\W_])(sample|trailer|proof)(?:[\W_]|$)/i

export function planArchive(
  files: DownloadedFile[],
  work: ArchiveWork,
  directories?: StorageDirectories | null,
): ArchivePlan {
  const leftOut: LeftOutFile[] = []
  const candidates: ArchiveCandidate[] = []
  for (const file of files) {
    const candidate = archiveCandidate(file, work.accept, work.resolvedFormat)
    if ('reason' in candidate) leftOut.push(candidate)
    else candidates.push(candidate)
  }

  const identified = work.identify(candidates, resolveStorageDirectories(directories), files.length)
  const claims = new Map<string, number>()
  for (const result of identified) {
    if ('position' in result) claims.set(result.position, (claims.get(result.position) ?? 0) + 1)
  }
  const placed: Array<Extract<Identified, { path: string }>> = []
  const positions = new Set<string>()
  let refusal: Refusal | null = null
  for (const result of identified) {
    if ('reason' in result) {
      leftOut.push({ path: result.file.path, reason: result.reason })
    } else if (
      positions.has(result.position) ||
      (work.duplicates === 'leave-out-all' && (claims.get(result.position) ?? 0) > 1)
    ) {
      if (work.duplicates === 'refuse') refusal = { reason: 'duplicate-position' }
      leftOut.push({ path: result.file.path, reason: 'duplicate-position' })
    } else {
      positions.add(result.position)
      placed.push(result)
    }
  }

  refusal ??= work.check?.(placed) ?? null
  if (refusal) {
    const why = refusal
    return { placements: [], leftOut: [...leftOut, ...placed.map(({ file }) => ({ path: file.path, ...why }))] }
  }
  return {
    placements: placed
      .map(({ file, path, episodeNumber }) => ({
        ...file,
        sourcePath: file.path,
        path,
        fileName: baseName(path),
        ...(episodeNumber === undefined ? {} : { episodeNumber }),
      }))
      .sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true })),
    leftOut,
  }
}

function archiveCandidate(
  file: DownloadedFile,
  accept: readonly FileClass[],
  resolvedFormat?: ArchiveWork['resolvedFormat'],
): ArchiveCandidate | (LeftOutFile & { reason: LeftOutReason }) {
  const path = normalizePath(file.path)
  if (!path) return { path: file.path, reason: 'unsafe-path' }
  if (isJunk(path)) return { path, reason: 'junk' }
  const contentType = resolvedContentTypeOf(resolvedFormat, accept) ?? contentTypeOf(path, accept)
  if (!contentType) return { path, reason: 'not-media' }
  return { ...file, path, contentType }
}

function resolvedContentTypeOf(
  resolvedFormat: ArchiveWork['resolvedFormat'],
  accept: readonly FileClass[],
): string | null {
  if (!resolvedFormat || !accept.includes(resolvedFormat.fileClass)) return null
  return resolvedFormat.contentType
}

export function normalizePath(path: string): string | null {
  const segments = path.replaceAll('\\', '/').split('/')
  if (segments.some((part) => part === '..')) return null
  const kept = segments.filter((part) => part && part !== '.')
  return kept.length ? kept.join('/') : null
}

function isJunk(path: string): boolean {
  const segments = path.split('/')
  const name = segments.at(-1) ?? ''
  if (name.startsWith('.')) return true
  if (segments.slice(0, -1).some((part) => junkDirectories.has(part.trim().toLowerCase()))) return true
  return junkNameToken.test(stemOf(name))
}

function contentTypeOf(path: string, accept: readonly FileClass[]): string | null {
  const extension = extensionOf(path)
  for (const fileClass of accept) {
    const contentType = contentTypes[fileClass][extension]
    if (typeof contentType === 'string') return contentType
  }
  return null
}

export function contentTypeForExtension(extension: string, fileClass: FileClass): string | null {
  return contentTypes[fileClass][extension.toLowerCase()] ?? null
}

export const nameKey = normalizeTitle

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function containsPhrase(haystack: string, needle: string): boolean {
  if (!needle) return false
  if (CJK.test(needle)) return haystack.includes(needle)
  return ` ${haystack} `.includes(` ${needle} `)
}

export function sharedRoot(paths: string[]): string {
  const [first] = paths
  const slash = first?.indexOf('/') ?? -1
  if (slash < 0) return ''
  const root = first.slice(0, slash + 1)
  return paths.every((path) => path.startsWith(root)) ? root : ''
}

export function extensionOf(path: string): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function stemOf(path: string): string {
  const name = baseName(path)
  const extension = extensionOf(name)
  return extension ? name.slice(0, -(extension.length + 1)) : name
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}
