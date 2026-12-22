import { normalizeMatchName } from '@shared/media-names'
import { writtenInLatin } from '@shared/release-names'
import type { BookDetails, BookEditionSummary } from '@shared/types/metadata'

const NON_LATIN_LANGUAGES = new Set([
  'chi',
  'zho',
  'jpn',
  'kor',
  'rus',
  'ukr',
  'bel',
  'bul',
  'srp',
  'mac',
  'gre',
  'grc',
  'heb',
  'yid',
  'ara',
  'per',
  'urd',
  'hin',
  'ben',
  'tam',
  'tel',
  'mar',
  'guj',
  'pan',
  'kan',
  'mal',
  'tha',
  'lao',
  'khm',
  'bur',
  'tib',
  'mon',
  'geo',
  'arm',
  'amh',
  'san',
  'nep',
  'sin',
])

const BRACKET = /[()[\]{}（）【】〔〕《》]/u
const PART_OR_SET = /\b(?:vol|vols|volume|volumes|part|parts|book|books|bk|pt|tome)\b\.?\s*(?:\d+|[ivxlc]+)\b/iu
const CHINESE_VOLUME = /第[\d一二三四五六七八九十百]+[冊册卷部集回]/u
const VOLUME_ENDING = /\s[上中下][冊册卷部集]?$/u
const NON_TRAILING_EQUALS = /=(?!\s*$)/u

function titleKey(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\s=.:;,/]+$/u, '')
    .replace(/^(?:the|an|a)\s+/iu, '')
  return normalizeMatchName(cleaned)
}

function cleanSpelling(title: string): string {
  return title.trim().replace(/[\s=.:;,/]+$/u, '')
}

function excludedTitle(title: string): boolean {
  const trimmed = title.trim()
  if (!trimmed) return true
  if (BRACKET.test(trimmed) || trimmed.includes('/')) return true
  if (NON_TRAILING_EQUALS.test(trimmed)) return true
  if (PART_OR_SET.test(trimmed)) return true
  if (CHINESE_VOLUME.test(trimmed)) return true
  return VOLUME_ENDING.test(trimmed)
}

function groupedTitles(
  editions: ReadonlyArray<{ title: string | null; languages: string[] }>,
  dropKey?: string,
): string[] {
  const groups = new Map<string, { count: number; first: number; spellings: string[] }>()
  editions.forEach((edition, index) => {
    const title = edition.title
    if (!title) return
    const key = titleKey(title)
    const spelling = cleanSpelling(title)
    if (!key || !spelling) return
    const group = groups.get(key)
    if (group) {
      group.count += 1
      if (!group.spellings.some((seen) => seen.toLowerCase() === spelling.toLowerCase())) group.spellings.push(spelling)
      return
    }
    groups.set(key, { count: 1, first: index, spellings: [spelling] })
  })
  const entries = [...groups.entries()].filter(
    ([key, group]) => key !== dropKey && (group.count >= 2 || groups.size === 1),
  )
  entries.sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
  return entries.flatMap(([, group]) => group.spellings)
}

export function otherBookTitles(
  book: Pick<BookDetails, 'title' | 'originalTitle' | 'editions'>,
): { language: string; native: string[]; english: string[] } | null {
  if (!writtenInLatin(book.title)) return null
  const mainKey = titleKey(book.title)
  if (!mainKey) return null
  const editions = (book.editions ?? []).filter(
    (edition): edition is BookEditionSummary & { title: string } =>
      typeof edition.title === 'string' && !excludedTitle(edition.title),
  )
  const matching = editions.filter((edition) => edition.languages[0] && titleKey(edition.title) === mainKey)
  if (matching.length === 0) return null
  const counts = new Map<string, number>()
  for (const edition of matching) {
    const language = edition.languages[0]!
    counts.set(language, (counts.get(language) ?? 0) + 1)
  }
  const language = [...counts].find(
    ([code, count]) => NON_LATIN_LANGUAGES.has(code) && count * 2 > matching.length,
  )?.[0]
  if (!language) return null
  const native = groupedTitles(
    editions.filter((edition) => edition.languages[0] === language && !writtenInLatin(edition.title)),
  )
  const english = groupedTitles(
    editions.filter((edition) => edition.languages[0] === 'eng' && writtenInLatin(edition.title)),
    mainKey,
  )
  const original = book.originalTitle?.trim()
  if (original && !writtenInLatin(original) && !excludedTitle(original)) {
    const spelling = cleanSpelling(original)
    const key = titleKey(original)
    if (spelling && key) {
      return { language, native: [spelling, ...native.filter((title) => titleKey(title) !== key)], english }
    }
  }
  return { language, native, english }
}
