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
import {
  type ArchiveCandidate,
  type ArchiveWork,
  baseName,
  containsPhrase,
  extensionOf,
  type FileTags,
  type Identified,
  nameKey,
} from '../archive'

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

type NameOutcome = { entry: MatchedBookFile } | { file: ArchiveCandidate; reason: LeftOutReason }

type TagState =
  | { kind: 'tag-candidate'; match: BookMatch }
  | { kind: 'no-album' }
  | { kind: 'title-no-author' }
  | { kind: 'other-book' }

interface TaggedFiles {
  states: Array<TagState | null>
  tagged: Set<number>
}

interface DeclaredTotal {
  total: number
  extra: boolean
  before: string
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
      const parsed = files.map((file) => parseBookFile(file, book))
      const outcomes = namesOutcomes(parsed)
      const namesPlaceAny = outcomes.some((outcome) => 'entry' in outcome)
      const tags = book.format === 'audiobook' ? classifyBookTags(files, parsed, book) : null
      const byTags = tags ? placeByTags(tags, files, parsed, outcomes, book, directories, totals) : null
      if (byTags) return byTags
      totals.clear()
      if (namesPlaceAny || !tags) return placeOutcomes(outcomes, book, directories, totals)
      return refuseTagged(tags, files, outcomes)
    },
    check(placed) {
      if (totals.size > 1) return { reason: 'chapter-count-mismatch' }
      const positions = placed.map(({ position }) => position)
      if (positions.includes('whole') && placed.length > 1) return { reason: 'duplicate-position' }
      const chapters = positions.filter((position) => /^\d+$/u.test(position)).map(Number)
      const lastChapter = Math.max(0, ...chapters)
      if (!lastChapter) return null
      if (lastChapter !== placed.length) return { reason: 'chapter-gap' }
      const [total] = totals
      return total !== undefined && lastChapter !== total ? { reason: 'chapter-count-mismatch' } : null
    },
  }
}

function allowedYears(matches: BookMatch[]): (match: BookMatch) => boolean {
  const exact = matches.some((match) => match.length === 0)
  const otherYears = matches.filter((match) => match.length > 0)
  const sameOtherYear =
    otherYears.length > 0 &&
    otherYears.every((match) => match.length === 1) &&
    new Set(otherYears.map((match) => match[0])).size === 1
  return (match) => match.length === 0 || (!exact && sameOtherYear)
}

function namesOutcomes(parsed: ParsedBookFile[]): NameOutcome[] {
  const matched = parsed.filter((entry): entry is MatchedBookFile => 'match' in entry)
  const allowed = allowedYears(matched.map(({ match }) => match))
  return parsed.map((entry) => {
    if (!('match' in entry)) return { file: entry.file, reason: entry.reason }
    if (!allowed(entry.match)) return { file: entry.file, reason: 'not-this-book' }
    return { entry }
  })
}

function placeOutcomes(
  outcomes: NameOutcome[],
  book: Book,
  dirs: ResolvedStorageDirectories,
  totals: Set<number>,
): Identified[] {
  return outcomes.map((outcome) => ('entry' in outcome ? placeBookFile(outcome.entry, book, dirs, totals) : outcome))
}

function classifyBookTags(files: ArchiveCandidate[], parsed: ParsedBookFile[], book: Book): TaggedFiles {
  const states = parsed.map((entry, index) =>
    'reason' in entry && entry.reason === 'wrong-format' ? null : classifyTags(files[index]!, book),
  )
  const candidates = states
    .map((state, index) => (state?.kind === 'tag-candidate' ? { index, match: state.match } : null))
    .filter((candidate): candidate is { index: number; match: BookMatch } => candidate !== null)
  const allowed = allowedYears(candidates.map(({ match }) => match))
  return {
    states,
    tagged: new Set(candidates.filter(({ match }) => allowed(match)).map(({ index }) => index)),
  }
}

function placeByTags(
  tags: TaggedFiles,
  files: ArchiveCandidate[],
  parsed: ParsedBookFile[],
  outcomes: NameOutcome[],
  book: Book,
  dirs: ResolvedStorageDirectories,
  totals: Set<number>,
): Identified[] | null {
  const { states, tagged } = tags
  if (tagged.size === 0) return null
  const namesPlaceAny = outcomes.some((outcome) => 'entry' in outcome)
  const undecided = files.some((_, index) => isUndecided(parsed[index]!, states[index] ?? null))
  if (tagged.size === 1) {
    const index = [...tagged][0]!
    if ('entry' in outcomes[index]!) return null
    if (!namesPlaceAny && !undecided && wholeBookByTags(files[index]!, book)) {
      totals.clear()
      return files.map((file, i) => {
        if (i === index) return placeBookFile(taggedEntry(file, null), book, dirs, totals)
        const outcome = outcomes[i]!
        return 'entry' in outcome ? placeBookFile(outcome.entry, book, dirs, totals) : outcome
      })
    }
  }
  const taggedIndices = [...tagged]
  const otherChapters: number[] = []
  let otherWhole = false
  for (let i = 0; i < outcomes.length; i++) {
    if (tagged.has(i)) continue
    const outcome = outcomes[i]!
    if (!('entry' in outcome)) continue
    if (outcome.entry.chapter === null) otherWhole = true
    else otherChapters.push(outcome.entry.chapter)
  }
  let numbers: Map<number, number> | null = null
  if (!otherWhole) {
    for (const source of [trackSource, discSource, titleSource, nameSource]) {
      const found = source(files, taggedIndices)
      if (found && formsChapters([...found.values(), ...otherChapters])) {
        numbers = found
        break
      }
    }
  }
  if (!numbers) return null
  if (undecided && taggedIndices.some((index) => !('entry' in outcomes[index]!))) return null
  const chosen = numbers
  const counts = taggedCounts(files, chosen)
  totals.clear()
  return files.map((file, index) => {
    if (tagged.has(index)) {
      const chapter = chosen.get(index)!
      return placeBookFile(taggedEntry(file, chapter, counts.get(index) ?? null), book, dirs, totals)
    }
    const outcome = outcomes[index]!
    return 'entry' in outcome ? placeBookFile(outcome.entry, book, dirs, totals) : outcome
  })
}

function wholeBookByTags(file: ArchiveCandidate, book: Book): boolean {
  const tags = file.tags
  const track = tags?.trackNumber
  const title = tags?.title?.trim()
  return (
    (track === undefined || track === 1) &&
    (!title || albumTitleMatch(book, title) !== null) &&
    !isChapterLabelFile(file.path)
  )
}

function taggedEntry(
  file: ArchiveCandidate,
  chapter: number | null,
  count: { total: number; extra: boolean } | null = null,
): MatchedBookFile {
  return {
    file,
    ext: extensionOf(file.path),
    chapter,
    position: chapter === null ? 'whole' : `${chapter}`,
    count,
    match: [],
  }
}

function taggedCounts(
  files: ArchiveCandidate[],
  numbers: Map<number, number>,
): Map<number, { total: number; extra: boolean }> {
  const declared = new Map<number, DeclaredTotal>()
  for (const [index, chapter] of numbers) {
    const count = declaredTotal(fileStem(files[index]!.path))
    if (!count) continue
    if (declaredChapter(count.before) !== chapter) return new Map()
    declared.set(index, count)
  }
  const counts = new Map<number, { total: number; extra: boolean }>()
  for (const [index, count] of declared) counts.set(index, { total: count.total, extra: false })
  return counts
}

function refuseTagged(tags: TaggedFiles, files: ArchiveCandidate[], outcomes: NameOutcome[]): Identified[] {
  const repeated = hasRepeatedTrack(files, [...tags.tagged])
  return files.map((file, index) => {
    if (tags.tagged.has(index)) return { file, reason: repeated ? 'duplicate-position' : 'chapter-gap' }
    const outcome = outcomes[index]!
    return 'entry' in outcome ? { file: outcome.entry.file, reason: 'not-this-book' } : outcome
  })
}

function classifyTags(file: ArchiveCandidate, book: Book): TagState {
  const tags = file.tags
  const album = tags?.album?.trim()
  if (!album) return { kind: 'no-album' }
  const match = albumTitleMatch(book, album)
  if (match === null) return { kind: 'other-book' }
  if (!tagNamesCreator(book, tags)) return { kind: 'title-no-author' }
  return { kind: 'tag-candidate', match }
}

function tagNamesCreator(book: Book, tags: FileTags | undefined): boolean {
  if (!tags) return false
  const names = [tags.albumArtist, tags.artist].filter((name): name is string => Boolean(name?.trim()))
  return names.some((name) => {
    const haystacks = [nameKey(name)]
    const reversed = name.match(/^([^,]+),\s+([^,]+)$/u)
    if (reversed) haystacks.push(nameKey(`${reversed[2]} ${reversed[1]}`))
    return book.creators.some((creator) => {
      const needle = nameKey(creator)
      return haystacks.some((haystack) => containsPhrase(haystack, needle))
    })
  })
}

function albumTitleMatch(book: Book, album: string): BookMatch | null {
  const text = album.normalize('NFKC').replace(/[[(]\s*unabridged\s*[\])]/giu, ' ')
  const catalog = book.year === null ? [] : [String(book.year)]
  const titles = titleNumbers(book)
  if (
    identifiesTitle(book, text, dropBracketed(catalog)) ||
    (titles.length > 0 && identifiesTitle(book, text, dropBracketed([...catalog, ...titles])))
  )
    return []
  if (!identifiesTitle(book, text, dropBareYears)) return null
  return closestOtherYears([text], new Set([...catalog, ...titles]))
}

function identifiesTitle(book: Book, text: string, drop: (text: string) => string): boolean {
  const keys = workKeys(text, drop)
  return book.titles.some((name) => {
    const wanted = nameKey(name)
    return Boolean(wanted) && keys.includes(wanted)
  })
}

function isUndecided(parsed: ParsedBookFile, state: TagState | null): boolean {
  if (!state || state.kind === 'tag-candidate' || state.kind === 'other-book') return false
  return !('match' in parsed)
}

function trackSource(files: ArchiveCandidate[], indices: number[]): Map<number, number> | null {
  const numbers = new Map<number, number>()
  for (const index of indices) {
    const track = files[index]!.tags?.trackNumber
    if (track === undefined || !Number.isInteger(track) || track < 1) return null
    numbers.set(index, track)
  }
  return numbers
}

function discSource(files: ArchiveCandidate[], indices: number[]): Map<number, number> | null {
  if (indices.length !== files.length) return null
  const byDisc = new Map<number, number[]>()
  for (const index of indices) {
    const { discNumber, trackNumber } = files[index]!.tags ?? {}
    if (discNumber === undefined || trackNumber === undefined) return null
    if (!Number.isInteger(discNumber) || !Number.isInteger(trackNumber) || discNumber < 1 || trackNumber < 1)
      return null
    byDisc.set(discNumber, [...(byDisc.get(discNumber) ?? []), trackNumber])
  }
  const discs = [...byDisc.keys()].sort((a, b) => a - b)
  if (discs.length === 0 || discs.some((disc, i) => disc !== i + 1)) return null
  for (const tracks of byDisc.values()) {
    const sorted = [...tracks].sort((a, b) => a - b)
    if (sorted.some((track, i) => track !== i + 1)) return null
  }
  const ordered = [...indices].sort((a, b) => {
    const first = files[a]!.tags!
    const second = files[b]!.tags!
    return first.discNumber! - second.discNumber! || first.trackNumber! - second.trackNumber!
  })
  const numbers = new Map<number, number>()
  for (const [position, index] of ordered.entries()) numbers.set(index, position + 1)
  return numbers
}

function titleSource(files: ArchiveCandidate[], indices: number[]): Map<number, number> | null {
  const numbers = new Map<number, number>()
  for (const index of indices) {
    const title = files[index]!.tags?.title
    const number = title ? titleChapterNumber(title) : null
    if (number === null) return null
    numbers.set(index, number)
  }
  return numbers
}

function titleChapterNumber(text: string): number | null {
  const bare = bareChapterNumber(text)
  if (bare !== null) return bare
  const leading = text.normalize('NFKC').trim().match(LEADING_CHAPTER)
  if (!leading) return null
  if (/^[1-9]\d{3}$/u.test(leading[1]!)) return null
  const number = Number(leading[1])
  return number >= 1 ? number : null
}

function nameSource(files: ArchiveCandidate[], indices: number[]): Map<number, number> | null {
  const numbers = new Map<number, number>()
  for (const index of indices) {
    const stem = fileStem(files[index]!.path)
    const declared = declaredTotal(stem)
    const number = bareChapterNumber(declared?.before ?? stem)
    if (number === null) return null
    numbers.set(index, number)
  }
  return numbers
}

const BARE_CHAPTER = /^(?:(?:chapter|ch|track|part|pt|disc|disk|cd)[\s._-]*)?(\d{1,4})$|^第(\d{1,4})[章節节回集]$/iu
const LEADING_CHAPTER = /^(\d{1,4})(?:\s*[-–—:.)]\s*|\s+)\S/u
const DECLARED_TOTAL = /(?<=[\d章節节回集])\s+of\s+(\d{1,4})(\D.*)?$/iu

function bareChapterNumber(text: string): number | null {
  const normalized = text.normalize('NFKC').trim()
  if (/^[1-9]\d{3}$/u.test(normalized)) return null
  const chapter = normalized.match(BARE_CHAPTER)
  if (!chapter) return null
  const number = Number(chapter[1] ?? chapter[2])
  return number >= 1 ? number : null
}

function fileStem(path: string): string {
  const name = baseName(path)
  const ext = extensionOf(path)
  return ext ? name.slice(0, -(ext.length + 1)) : name
}

function declaredTotal(stem: string): DeclaredTotal | null {
  const normalized = stem.normalize('NFKC').trim()
  const count = normalized.match(DECLARED_TOTAL)
  if (!count) return null
  return { total: Number(count[1]), extra: Boolean(count[2]), before: normalized.slice(0, count.index) }
}

function declaredChapter(text: string): number | null {
  const parts = text.split(/\s+(?:--?|–|—)\s+/u)
  return bareChapterNumber(parts.at(-1) ?? '')
}

function isChapterLabelFile(path: string): boolean {
  const stem = fileStem(path)
  const declared = declaredTotal(stem)
  return bareChapterNumber(declared?.before ?? stem) !== null
}

function formsChapters(numbers: number[]): boolean {
  const count = numbers.length
  if (count === 0) return false
  const seen = new Set<number>()
  for (const number of numbers) {
    if (!Number.isInteger(number) || number < 1 || number > count || seen.has(number)) return false
    seen.add(number)
  }
  return seen.size === count
}

function hasRepeatedTrack(files: ArchiveCandidate[], indices: number[]): boolean {
  const tracks = indices
    .map((index) => files[index]!.tags?.trackNumber)
    .filter((track): track is number => track !== undefined)
  return new Set(tracks).size !== tracks.length
}

function parseBookFile(file: ArchiveCandidate, book: Book): ParsedBookFile {
  const source = file.path
  const ext = extensionOf(source)
  if (scannedBookFormat(source) !== book.format) return { file, reason: 'wrong-format' }
  const stem = fileStem(source)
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
  const declared = declaredTotal(stem)
  const chapter = chapterNumber(declared?.before ?? normalized, folders, match)
  if (!chapter) return { file, reason: 'not-this-book' }
  return {
    file,
    ext,
    chapter: chapter.number,
    position: `${chapter.number}`,
    count: declared ? { total: declared.total, extra: declared.extra } : null,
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
  const chapter = bare.match(BARE_CHAPTER)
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
