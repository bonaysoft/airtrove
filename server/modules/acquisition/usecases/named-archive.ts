import { NoArchivableFilesError } from '@server/kernel/errors'
import { type AlbumTrack, isBookChapter, placeAudioFile, scannedBookFormat } from '@server/modules/library'
import { resolveStorageDirectories } from '@shared/download-metadata'
import { namesWantedPerformance } from '@shared/indexer-search'
import { normalizeTitle } from '@shared/media-names'
import type { BookFormat } from '@shared/types/library'
import type { ResolvedStorageDirectories, StorageDirectories } from '@shared/types/storage'
import { audiobookGroupKey, normalizeMatchName, parseAudioPath, readAlbumGuess, readBookGuess } from '@tftt/airfin-core'
import {
  type ArchivePlacement,
  archiveCandidates,
  baseName,
  type DownloadedFile,
  extensionOf,
  type ArchiveSubject as GeneralSubject,
  pad,
  planArchive,
  segment,
} from '../domain/archive-layout'

interface Work {
  title: string
  year: number | null
  titles: string[]
  creators: string[]
  releaseTitle: string
}

interface Album extends Work {
  kind: 'album'
  artist: string
  tracks: AlbumTrack[]
  recordingKey: string | null
  sourceSong?: { title: string; artists: string[] }
}

interface Book extends Work {
  kind: 'book'
  format: BookFormat
  author: string
}

interface Destination {
  path: string
  slot: string | number
  total?: number
}

interface ChapterDeclaration {
  total: number
}

export type ArchiveSubject = GeneralSubject | Album | Book

export function planDownloadArchive(
  files: DownloadedFile[],
  subject: ArchiveSubject,
  directories?: StorageDirectories | null,
): ArchivePlacement[] {
  if (subject.kind !== 'album' && subject.kind !== 'book') return planArchive(files, subject, directories)
  const dirs = resolveStorageDirectories(directories)
  const ebook = subject.kind === 'book' && subject.format === 'ebook'
  const candidates = archiveCandidates(files, [ebook ? 'book' : 'audio'])
  const placements: ArchivePlacement[] = []
  const slots = new Set<string | number>()
  let lastChapter = 0
  let declaredTotal: number | undefined
  for (const file of candidates) {
    const target = subject.kind === 'album' ? albumPath(file.path, subject, dirs) : bookPath(file.path, subject, dirs)
    if (!target) continue
    if (target.total !== undefined) {
      if (declaredTotal !== undefined && declaredTotal !== target.total) return []
      declaredTotal = target.total
    }
    if (!('slot' in target)) continue
    if (slots.has(target.slot)) return []
    slots.add(target.slot)
    if (typeof target.slot === 'number') lastChapter = Math.max(lastChapter, target.slot)
    placements.push({ ...file, sourcePath: file.path, path: target.path, fileName: baseName(target.path) })
  }
  if (slots.has('whole') && placements.length > 1) return []
  if (lastChapter && (lastChapter !== slots.size || (declaredTotal !== undefined && lastChapter !== declaredTotal)))
    return []
  return placements.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }))
}

function albumPath(source: string, album: Album, dirs: ResolvedStorageDirectories): Destination | null {
  const ext = extensionOf(source)
  if (ext === 'm4b') return null
  if (album.recordingKey && source !== album.releaseTitle) return null
  const song = album.sourceSong
  const track = placeAudioFile(source, album.tracks, {
    artists: song ? [...album.creators, ...song.artists, song.artists.join(', ')] : album.creators,
    recording: album.recordingKey && song ? { key: album.recordingKey, title: song.title } : undefined,
  })
  if (!track || (album.recordingKey && track.recordingKey !== album.recordingKey)) return null
  const names = [...album.titles, track.title]
  if (!namesWantedPerformance(source, names) || !namesWantedPerformance(album.releaseTitle, names)) return null
  const folders = source.split('/').slice(0, -1)
  const discFolder = folders.at(-1)?.match(/^(?:disc|cd|disk)[\s._-]*(\d{1,2})\b/iu)
  if (discFolder) {
    if (Number(discFolder[1]) !== track.discNumber) return null
    folders.pop()
  }
  if (!album.recordingKey && !identifiesAlbum(album, folders)) return null
  const { discNumber, trackNumber } = track
  const multiDisc = album.tracks.some((t) => t.discNumber !== 1)
  const disc = multiDisc ? `CD ${discNumber}/` : ''
  const path = `${dirs.music}/${segment(album.artist)}/${dated(album)}/${disc}${pad(trackNumber)} - ${segment(track.title)}.${ext}`
  const parsed = parseAudioPath(path)
  if (
    !parsed ||
    parsed.trackNumber !== trackNumber ||
    (parsed.discNumber ?? 1) !== discNumber ||
    !same(parsed.title, track.title)
  )
    throw new NoArchivableFilesError()
  checkPath(readAlbumGuess(path, '', dirs), album, album.artist)
  return { path, slot: `${discNumber}/${trackNumber}` }
}

function bookPath(
  source: string,
  book: Book,
  dirs: ResolvedStorageDirectories,
): Destination | ChapterDeclaration | null {
  const ext = extensionOf(source)
  if (scannedBookFormat(source) !== book.format) return null
  const name = baseName(source)
  const stem = name.slice(0, -(ext.length + 1))
  const folders = source.split('/').slice(0, -1)
  const author = segment(book.author)
  const shelf = `${dirs[book.format]}/${author}`
  let path: string
  let slot: string | number = book.format === 'ebook' ? ext : 'whole'
  let total: number | undefined
  if (identifiesWork(book, [...folders, stem])) {
    path = book.format === 'ebook' ? `${shelf}/${dated(book, ` - ${author}`)}.${ext}` : `${shelf}/${dated(book)}.${ext}`
  } else {
    if (book.format !== 'audiobook') return null
    const normalized = stem.normalize('NFKC').trim()
    const count = normalized.match(/(?<=[\d章節节回集])\s+of\s+(\d{1,4})(\D.*)?$/iu)
    const chapter = chapterNumber(normalized.slice(0, count?.index), folders, book)
    if (!chapter) return null
    if (count) {
      total = Number(count[1])
      if (count[2]) return { total }
    }
    slot = chapter
    path = `${shelf}/${dated(book)}/Chapter ${pad(slot)}.${ext}`
  }
  const grouped = Boolean(audiobookGroupKey(path, '', dirs))
  if (grouped !== (typeof slot === 'number') || (grouped && !isBookChapter(path))) throw new NoArchivableFilesError()
  checkPath(readBookGuess(path, '', dirs), book, book.author)
  return { path, slot, total }
}

function chapterNumber(stem: string, folders: string[], book: Book) {
  const parts = stem.split(/\s+(?:--?|–|—)\s+/u)
  const bare = parts.pop()!.trim()
  if (/^[1-9]\d{3}$/u.test(bare)) return null
  const chapter = bare.match(
    /^(?:(?:chapter|ch|track|part|pt|disc|disk|cd)[\s._-]*)?(\d{1,4})$|^第(\d{1,4})[章節节回集]$/iu,
  )
  if (!chapter) return null
  const number = Number(chapter[1] ?? chapter[2])
  if (parts.length === 1 && /^\d+$/u.test(parts[0]!)) {
    if (Number(parts[0]) !== number) return null
    parts.pop()
  }
  if (parts.length === 2) parts[0] = parts[0]!.replace(/^([^,]+),\s+([^,]+)$/u, '$2 $1')
  const context = parts.length ? [...folders, parts.join(' - ')] : folders
  if (!identifiesWork(book, context) || number < 1) return null
  return number
}

function dated(work: Work, suffix = '') {
  return segment(work.title) + suffix + (work.year ? ` (${work.year})` : '')
}

function same(actual: string | null | undefined, expected: string) {
  return Boolean(actual && normalizeMatchName(actual) && normalizeMatchName(actual) === normalizeMatchName(expected))
}

function checkPath(guess: ReturnType<typeof readBookGuess>, work: Work, creator: string) {
  if (!same(guess.title, work.title) || !same(guess.creator, creator) || guess.year !== work.year)
    throw new NoArchivableFilesError()
}

function identifiesAlbum(album: Album, folders: string[]): boolean {
  const title = folders.at(-1)
  if (!title) return hasAlbumTitle(album, album.releaseTitle) && hasAlbumCreator(album, album.releaseTitle)
  if (!hasAlbumTitle(album, title)) return false
  if (hasAlbumCreator(album, title)) return true
  const outer = folders.at(-2)
  if (outer) {
    if (hasAlbumCreator(album, outer)) return true
    const grand = folders.at(-3)
    return Boolean(grand && hasAlbumTitle(album, outer) && hasAlbumCreator(album, grand))
  }
  return (
    startsWithAlbumTitle(album, title) &&
    hasAlbumTitle(album, album.releaseTitle) &&
    hasAlbumCreator(album, album.releaseTitle)
  )
}

function hasAlbumTitle(album: Album, text: string): boolean {
  const haystack = normalizeTitle(text)
  return album.titles.some((name) => containsPhrase(haystack, normalizeTitle(name)))
}

function hasAlbumCreator(album: Album, text: string): boolean {
  const haystack = normalizeTitle(text)
  return album.creators.some((creator) => containsPhrase(haystack, normalizeTitle(creator)))
}

function startsWithAlbumTitle(album: Album, text: string): boolean {
  const haystack = normalizeTitle(text).replace(/^\d{4} /u, '')
  return album.titles.some((name) => {
    const needle = normalizeTitle(name)
    return Boolean(needle) && `${haystack} `.startsWith(`${needle} `)
  })
}

function containsPhrase(haystack: string, needle: string): boolean {
  if (!needle) return false
  if (/[\u4e00-\u9fff]/u.test(needle)) return haystack.includes(needle)
  return ` ${haystack} `.includes(` ${needle} `)
}

function identifiesWork(work: Work, parts: string[]) {
  const title = parts.at(-1) ?? work.releaseTitle
  const key = workName(title, work.year)
  const outer = parts.at(-2)
  const release = workName(work.releaseTitle, work.year)
  return work.titles.some((name) => {
    const wanted = normalizeTitle(name)
    if (!wanted) return false
    return work.creators.some((creator) => {
      const credit = normalizeTitle(creator)
      if (!credit) return false
      const attributed = [`${credit} ${wanted}`, `${wanted} ${credit}`, `${wanted} by ${credit}`]
      if (attributed.includes(key)) return true
      if (key !== wanted) return false
      if (outer) {
        const parent = workName(outer, work.year)
        if (attributed.includes(parent) || parent === credit) return true
        if (parent !== wanted) return false
        if (parts.length > 2) return normalizeTitle(parts.at(-3)!) === credit
      }
      return attributed.includes(release)
    })
  })
}

function workName(value: string, year: number | null) {
  const clean = value
    .normalize('NFKC')
    .replace(/[[(](?:flac|mp3|epub|m4b|pdf|audiobook)(?:[\s\d.-]*(?:bit|khz|kbps))*[\])]/giu, ' ')
    .replace(/\s+(?:flac|mp3|epub|m4b|pdf|audiobook)$/iu, '')
  return normalizeTitle(year ? clean.replace(`(${year})`, ' ').replace(`[${year}]`, ' ') : clean)
}
