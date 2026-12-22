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

type BookMatch = string[]

interface MatchedBookFile {
  file: ArchiveCandidate
  ext: string
  chapter: number | null
  position: string
  count: { total: number; extra: boolean } | null
  match: BookMatch
}

type ParsedBookFile = MatchedBookFile | { file: ArchiveCandidate; reason: LeftOutReason }

export function bookWork(book: Book): ArchiveWork & Book {
  const totals = new Set<number>()
  return {
    kind: 'book',
    ...book,
    accept: [book.format === 'ebook' ? 'book' : 'audio'],
    duplicates: 'refuse',
    identify(files, directories) {
      totals.clear()
      const parsed = files.map((file) => parseBookFile(file, book))
      const matched = parsed.filter((entry): entry is MatchedBookFile => 'match' in entry)
      const exact = matched.some(({ match }) => match.length === 0)
      const otherYears = matched.filter(({ match }) => match.length > 0)
      const sameOtherYear =
        otherYears.length > 0 &&
        otherYears.every(({ match }) => match.length === 1) &&
        new Set(otherYears.map(({ match }) => match[0])).size === 1
      return parsed.map((entry) => {
        if (!('match' in entry)) return { file: entry.file, reason: entry.reason }
        if (entry.match.length > 0 && (exact || !sameOtherYear)) return { file: entry.file, reason: 'not-this-book' }
        return placeBookFile(entry, book, directories, totals)
      })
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

function parseBookFile(file: ArchiveCandidate, book: Book): ParsedBookFile {
  const source = file.path
  const ext = extensionOf(source)
  if (scannedBookFormat(source) !== book.format) return { file, reason: 'wrong-format' }
  const name = baseName(source)
  const stem = name.slice(0, -(ext.length + 1))
  const folders = source.split('/').slice(0, -1)
  const texts = [stem, ...folders.slice().reverse(), book.releaseTitle]
  const match = (parts: string[]) => matchBook(book, parts, texts)
  const whole = match([...folders, stem])
  if (whole) {
    return {
      file,
      ext,
      chapter: null,
      position: book.format === 'ebook' ? ext : 'whole',
      count: null,
      match: whole,
    }
  }
  if (book.format !== 'audiobook') return { file, reason: 'not-this-book' }
  const normalized = stem.normalize('NFKC').trim()
  const count = normalized.match(/(?<=[\d章節节回集])\s+of\s+(\d{1,4})(\D.*)?$/iu)
  const chapter = chapterNumber(normalized.slice(0, count?.index), folders, match)
  if (!chapter) return { file, reason: 'not-this-book' }
  return {
    file,
    ext,
    chapter: chapter.number,
    position: `${chapter.number}`,
    count: count ? { total: Number(count[1]), extra: Boolean(count[2]) } : null,
    match: chapter.match,
  }
}

function placeBookFile(
  entry: MatchedBookFile,
  book: Book,
  dirs: ResolvedStorageDirectories,
  totals: Set<number>,
): Identified {
  const { file, ext, chapter, position, count } = entry
  if (count) {
    totals.add(count.total)
    if (count.extra) return { file, reason: 'not-this-book' }
  }
  const path =
    book.format === 'ebook'
      ? ebookPath(book, ext, dirs)
      : chapter === null
        ? audiobookPath(book, ext, dirs)
        : audiobookChapterPath(book, chapter, ext, dirs)
  if (!readsBackAsBook(path, book, position !== 'whole' && book.format === 'audiobook', dirs))
    throw new NoArchivableFilesError()
  return { file, path, position }
}

function chapterNumber(
  stem: string,
  folders: string[],
  match: (parts: string[]) => BookMatch | null,
): { number: number; match: BookMatch } | null {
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
  if (number < 1) return null
  const found = match(context)
  if (!found) return null
  return { number, match: found }
}

function matchBook(book: Book, parts: string[], texts: string[]): BookMatch | null {
  const catalog = book.year === null ? [] : [String(book.year)]
  const titles = titleNumbers(book)
  if (
    identifiesWork(book, parts, dropBracketed(catalog)) ||
    (titles.length > 0 && identifiesWork(book, parts, dropBracketed([...catalog, ...titles])))
  )
    return []
  if (!identifiesWork(book, parts, dropBareYears)) return null
  return closestOtherYears(texts, new Set([...catalog, ...titles]))
}

function titleNumbers(book: Book) {
  const numbers: string[] = []
  for (const title of book.titles.map(nameKey)) {
    if (/^\d+$/u.test(title)) numbers.push(title)
  }
  return numbers
}

function dropBracketed(years: string[]): (text: string) => string {
  return (text) => years.reduce((out, year) => out.replace(`(${year})`, ' ').replace(`[${year}]`, ' '), text)
}

const bareYear = /\(((?:1\d|20)\d{2})\)|\[((?:1\d|20)\d{2})\]/gu

function dropBareYears(text: string): string {
  return text.normalize('NFKC').replace(bareYear, ' ')
}

function closestOtherYears(texts: string[], excluded: Set<string>): string[] {
  for (const text of texts) {
    const years = [...new Set(bareYears(text))].filter((year) => !excluded.has(year))
    if (years.length > 0) return years
  }
  return []
}

function bareYears(text: string): string[] {
  const years: string[] = []
  for (const match of text.normalize('NFKC').matchAll(bareYear)) {
    const year = match[1] ?? match[2]
    if (year) years.push(year)
  }
  return years
}

function identifiesWork(book: Book, parts: string[], drop: (text: string) => string) {
  const title = parts.at(-1) ?? book.releaseTitle
  const keys = workKeys(title, drop)
  const outer = parts.at(-2)
  const release = workKeys(book.releaseTitle, drop)
  return book.titles.some((name) => {
    const wanted = nameKey(name)
    if (!wanted) return false
    return book.creators.some((creator) => {
      const credit = nameKey(creator)
      if (!credit) return false
      const attributed = [`${credit} ${wanted}`, `${wanted} ${credit}`, `${wanted} by ${credit}`]
      if (keys.some((key) => attributed.includes(key))) return true
      if (!keys.includes(wanted)) return false
      if (outer) {
        const parents = workKeys(outer, drop)
        if (parents.some((parent) => attributed.includes(parent) || parent === credit)) return true
        if (!parents.includes(wanted)) return false
        if (parts.length > 2) return nameKey(parts.at(-3)!) === credit
      }
      return release.some((key) => attributed.includes(key))
    })
  })
}

const formatTag = '(?:epub|mobi|pdf|azw3|m4b|mp3|flac|audiobook)(?:[\\s\\d.-]*(?:bit|khz|kbps))*'
const formatBrackets = new RegExp(`[[(]\\s*${formatTag}(?:[\\s,+-]+${formatTag})*\\s*[\\])]`, 'giu')
const formatWord = /^(?:epub|mobi|pdf|azw3|m4b|mp3|flac|audiobook)$/u

function workName(value: string, drop: (text: string) => string) {
  return nameKey(drop(value.normalize('NFKC').replace(formatBrackets, ' ')))
}

function workKeys(value: string, drop: (text: string) => string): string[] {
  const words = workName(value, drop).split(' ')
  const keys = [words.join(' ')]
  while (words.length > 1 && formatWord.test(words.at(-1)!)) {
    words.pop()
    keys.push(words.join(' '))
  }
  return keys
}
