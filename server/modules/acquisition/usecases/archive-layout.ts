import { readEpisode } from '@server/kernel/domain/media-file'
import { episodePath, filmPath, folderFilePath, seriesFilePath } from '@server/modules/library'
import { resolveStorageDirectories } from '@shared/download-metadata'
import { releaseSeasons } from '@shared/release-season'
import type { ResolvedStorageDirectories, StorageDirectories } from '@shared/types/storage'

export interface DownloadedFile {
  path: string
  sizeBytes: number
  fileIdx: number | null
}

export type ArchiveSubject =
  | { kind: 'movie'; title: string; year: number | null; tmdbId: number }
  | { kind: 'series'; title: string; year: number | null; tmdbId: number; releaseTitle: string | null }
  | { kind: 'files'; folder: string; accept: FileClass[] }

export type FileClass = 'video' | 'audio' | 'book'

export interface ArchivePlacement {
  sourcePath: string
  path: string
  fileName: string
  contentType: string
  sizeBytes: number
  fileIdx: number | null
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
const junkNameToken = /(?:^|[\W_])(sample|trailer|rarbg|etrg|proof)(?:[\W_]|$)/i

export function planArchive(
  files: DownloadedFile[],
  subject: ArchiveSubject,
  directories?: StorageDirectories | null,
): ArchivePlacement[] {
  const resolvedDirs = resolveStorageDirectories(directories)
  const kept = archiveCandidates(files, subject.kind === 'files' ? subject.accept : ['video']).sort((a, b) =>
    orderOf(a, b, subject),
  )
  const root = sharedRoot(kept.map((file) => file.path))
  const placements = kept.map((file) => {
    const path = placePath(file.path.slice(root.length), subject, resolvedDirs)
    return {
      sourcePath: file.path,
      path,
      fileName: baseName(path),
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      fileIdx: file.fileIdx,
    }
  })
  if (subject.kind === 'files') {
    const shelves = [resolvedDirs.music, resolvedDirs.ebook, resolvedDirs.audiobook].map(
      (dir) => `${dir.toLowerCase()}/`,
    )
    return withUniquePaths(
      placements.filter((file) => !shelves.some((shelf) => file.path.toLowerCase().startsWith(shelf))),
    )
  }
  return withUniquePaths(placements)
}

export function archiveCandidates(files: DownloadedFile[], accept: FileClass[]) {
  return files.flatMap((file) => {
    const path = normalizePath(file.path)
    if (!path || isJunk(path)) return []
    const contentType = contentTypeOf(path, accept)
    return contentType ? [{ ...file, path, contentType }] : []
  })
}

function placePath(sourcePath: string, subject: ArchiveSubject, directories: ResolvedStorageDirectories): string {
  const extension = extensionOf(sourcePath)
  if (subject.kind === 'movie') return filmPath(subject, extension, directories)
  if (subject.kind === 'series') {
    const episode = readEpisode(baseName(sourcePath))
    if (episode) return episodePath(subject, episode, extension, directories)
    const season = onlySeason(subject.releaseTitle)
    return seriesFilePath(subject, season, baseName(sourcePath), extension, directories)
  }
  return folderFilePath(subject.folder, sourcePath, extension)
}

function sharedRoot(paths: string[]): string {
  const [first] = paths
  const slash = first?.indexOf('/') ?? -1
  if (slash < 0) return ''
  const root = first.slice(0, slash + 1)
  return paths.every((path) => path.startsWith(root)) ? root : ''
}

function orderOf(
  a: { path: string; sizeBytes: number },
  b: { path: string; sizeBytes: number },
  subject: ArchiveSubject,
): number {
  if (subject.kind === 'series') {
    const ea = readEpisode(baseName(a.path))
    const eb = readEpisode(baseName(b.path))
    if (ea && eb) {
      if (ea.seasonNumber !== eb.seasonNumber) return ea.seasonNumber - eb.seasonNumber
      if (ea.episodeNumber !== eb.episodeNumber) return ea.episodeNumber - eb.episodeNumber
    }
  }
  if (subject.kind === 'files') return a.path.localeCompare(b.path)
  return b.sizeBytes - a.sizeBytes
}

function withUniquePaths(placements: ArchivePlacement[]): ArchivePlacement[] {
  const taken = new Set<string>()
  return placements.map((placement) => {
    let path = placement.path
    const extension = extensionOf(path)
    const stem = path.slice(0, path.length - extension.length - 1)
    for (let part = 2; taken.has(path.toLowerCase()); part += 1) {
      path = `${stem} - pt${part}.${extension}`
    }
    taken.add(path.toLowerCase())
    return path === placement.path ? placement : { ...placement, path, fileName: baseName(path) }
  })
}

function normalizePath(path: string): string | null {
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
  return junkNameToken.test(name.slice(0, name.length - extensionOf(name).length - 1))
}

function contentTypeOf(path: string, accept: FileClass[]): string | null {
  const extension = extensionOf(path)
  for (const fileClass of accept) {
    const contentType = contentTypes[fileClass][extension]
    if (typeof contentType === 'string') return contentType
  }
  return null
}

function onlySeason(releaseTitle: string | null): number | null {
  const seasons = releaseSeasons(releaseTitle ?? '')
  return seasons.length === 1 ? seasons[0] : null
}

export function extensionOf(path: string): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}
