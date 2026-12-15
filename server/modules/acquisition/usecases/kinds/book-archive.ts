import { NoArchivableFilesError } from '@server/kernel/errors'
import {
  audiobookChapterPath,
  audiobookPath,
  ebookPath,
  readsBackAsBook,
  scannedBookFormat,
} from '@server/modules/library'
import type { LeftOutReason } from '@shared/types/acquisition'
import type { BookFormat } from '@shared/types/library'
import type { ResolvedStorageDirectories } from '@shared/types/storage'
import { type ArchiveCandidate, type ArchiveWork, baseName, extensionOf, type Identified, nameKey } from '../archive'

export interface Book {
  title: string
  year: number | null
  titles: string[]
  creators: string[]
  releaseTitle: string
  format: BookFormat
  author: string
}

export function bookWork(book: Book): ArchiveWork & Book {
  const totals = new Set<number>()
  return {
    kind: 'book',
    ...book,
    accept: [book.format === 'ebook' ? 'book' : 'audio'],
    duplicates: 'refuse',
    identify(files, directories) {
      totals.clear()
      return files.map((file) => identifyBookFile(file, book, directories, totals))
    },
    check(placed) {
      if (totals.size > 1) return 'chapter-count-mismatch'
      const positions = placed.map(({ position }) => position)
      if (positions.includes('whole') && placed.length > 1) return 'duplicate-position'
      const chapters = positions.filter((position) => /^\d+$/u.test(position)).map(Number)
      const lastChapter = Math.max(0, ...chapters)
      if (!lastChapter) return null
      if (lastChapter !== placed.length) return 'chapter-gap'
      const [total] = totals
      return total !== undefined && lastChapter !== total ? 'chapter-count-mismatch' : null
    },
  }
}

function identifyBookFile(
  file: ArchiveCandidate,
  book: Book,
  dirs: ResolvedStorageDirectories,
  totals: Set<number>,
): Identified {
  const left = (reason: LeftOutReason) => ({ file, reason })
  const source = file.path
  const ext = extensionOf(source)
  if (scannedBookFormat(source) !== book.format) return left('wrong-format')
  const name = baseName(source)
  const stem = name.slice(0, -(ext.length + 1))
  const folders = source.split('/').slice(0, -1)
  let path: string
  let position: string = book.format === 'ebook' ? ext : 'whole'
  if (identifiesWork(book, [...folders, stem])) {
    path = book.format === 'ebook' ? ebookPath(book, ext, dirs) : audiobookPath(book, ext, dirs)
  } else {
    if (book.format !== 'audiobook') return left('not-this-book')
    const normalized = stem.normalize('NFKC').trim()
    const count = normalized.match(/(?<=[\d章節节回集])\s+of\s+(\d{1,4})(\D.*)?$/iu)
    const chapter = chapterNumber(normalized.slice(0, count?.index), folders, book)
    if (!chapter) return left('not-this-book')
    if (count) {
      totals.add(Number(count[1]))
      if (count[2]) return left('not-this-book')
    }
    position = `${chapter}`
    path = audiobookChapterPath(book, chapter, ext, dirs)
  }
  if (!readsBackAsBook(path, book, position !== 'whole' && book.format === 'audiobook', dirs))
    throw new NoArchivableFilesError()
  return { file, path, position }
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

function identifiesWork(book: Book, parts: string[]) {
  const title = parts.at(-1) ?? book.releaseTitle
  const key = workName(title, book.year)
  const outer = parts.at(-2)
  const release = workName(book.releaseTitle, book.year)
  return book.titles.some((name) => {
    const wanted = nameKey(name)
    if (!wanted) return false
    return book.creators.some((creator) => {
      const credit = nameKey(creator)
      if (!credit) return false
      const attributed = [`${credit} ${wanted}`, `${wanted} ${credit}`, `${wanted} by ${credit}`]
      if (attributed.includes(key)) return true
      if (key !== wanted) return false
      if (outer) {
        const parent = workName(outer, book.year)
        if (attributed.includes(parent) || parent === credit) return true
        if (parent !== wanted) return false
        if (parts.length > 2) return nameKey(parts.at(-3)!) === credit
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
  return nameKey(year ? clean.replace(`(${year})`, ' ').replace(`[${year}]`, ' ') : clean)
}
