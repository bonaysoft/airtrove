import { normalizeTitle, withoutNationalityMark } from './media-names'
import { releaseCoversSeason, seasonSearchToken } from './release-season'
import type { DownloadSearchTarget, ReleaseFull } from './types/acquisition'
import type { MediaKind } from './types/common'

export interface ReleaseMatchCriteria {
  query: string
  title?: string
  originalTitle?: string
  localizedTitle?: string
  englishTitle?: string | null
  originalLanguage?: string | null
  aliases?: string[]
  year?: string | null
  kind?: MediaKind
  imdbId?: string | null
  tmdbId?: number | null
  tvdbId?: number | null
  seasonNumber?: number | null
}

export interface ResourceDownloadSearchInput {
  mediaKey?: string
  target: DownloadSearchTarget
  query: string
  title?: string
  aliases?: string[]
  creators?: string[]
  year?: string | null
  formats?: string[]
  narrator?: string | null
}

export interface ResourceSearchQuery {
  query: string
  searchType: 'search' | 'audiosearch' | 'booksearch'
  categories?: number[]
}

interface TargetConfig {
  searchType: ResourceSearchQuery['searchType']
  categories: number[]
  categoryTerms: string[]
  formatTerms: string[]
  minimumScore: number
}

const targetConfigs: Record<DownloadSearchTarget, TargetConfig> = {
  music: {
    searchType: 'audiosearch',
    categories: [3000, 3040],
    categoryTerms: ['audio', 'music', 'mp3', 'lossless', 'flac'],
    formatTerms: ['flac', 'mp3', 'aac', 'm4a', 'lossless', 'cd'],
    minimumScore: 65,
  },
  ebook: {
    searchType: 'booksearch',
    categories: [7000, 7020],
    categoryTerms: ['books', 'ebook'],
    formatTerms: ['ebook', 'epub', 'mobi', 'azw3', 'pdf'],
    minimumScore: 65,
  },
  audiobook: {
    searchType: 'audiosearch',
    categories: [3030],
    categoryTerms: ['audio', 'audiobook'],
    formatTerms: ['audiobook', 'm4b', 'm4a', 'mp3'],
    minimumScore: 70,
  },
}

export type ReleaseTitleSearchKind = 'original' | 'localized' | 'english' | 'alternative'

export interface ReleaseTitleSearch extends ReleaseMatchCriteria {
  titleKind: ReleaseTitleSearchKind
}

export function buildTitleSearches(input: ReleaseMatchCriteria): ReleaseTitleSearch[] {
  const candidates: Array<{ title: string | null | undefined; titleKind: ReleaseTitleSearchKind }> = [
    { title: input.originalTitle || input.title, titleKind: 'original' },
    { title: input.englishTitle, titleKind: 'english' },
    { title: input.localizedTitle, titleKind: 'localized' },
    ...(input.aliases ?? []).map((title) => ({ title, titleKind: 'alternative' as const })),
  ]
  const seen = new Set<string>()
  const searches: ReleaseTitleSearch[] = []

  for (const candidate of candidates) {
    const title = candidate.title?.trim()
    if (!title) continue
    const key = title.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    searches.push({
      ...input,
      query: titleSearchQuery(title, input),
      titleKind: candidate.titleKind,
    })
    if (searches.length === 8) break
  }

  return searches.length > 0 ? searches : [{ ...input, titleKind: 'original' }]
}

function titleSearchQuery(title: string, input: ReleaseMatchCriteria): string {
  if (input.seasonNumber != null) return `${title} ${seasonSearchToken(input.seasonNumber)}`
  return [title, input.year].filter(Boolean).join(' ')
}

export function filterExactMediaMatches(items: ReleaseFull[], input: ReleaseMatchCriteria): ReleaseFull[] {
  const imdbId = parseImdbNumber(input.imdbId ?? undefined)
  const seasonNumber = input.seasonNumber
  return items.filter((item) => {
    if (seasonNumber != null && !releaseCoversSeason(item.title, seasonNumber)) return false
    if (imdbId && item.imdbId === imdbId) return true
    if (input.tmdbId && item.tmdbId === input.tmdbId) return true
    if (input.tvdbId && item.tvdbId === input.tvdbId) return true
    if (item.imdbId || item.tmdbId || item.tvdbId) return false
    return matchesExpectedTitle(item, input)
  })
}

export function getResourceSearchQueries(
  input: ResourceDownloadSearchInput,
  includeCategories: boolean,
): ResourceSearchQuery[] {
  const config = targetConfigs[input.target]
  return buildResourceQueries(input).map((query) => ({
    query,
    searchType: config.searchType,
    categories: includeCategories ? config.categories : undefined,
  }))
}

export function scoreResourceResults(items: ReleaseFull[], input: ResourceDownloadSearchInput): ReleaseFull[] {
  const scoredItems: Array<{ item: ReleaseFull; score: number | null }> = items.map((item) => ({
    item: { ...item, downloadTarget: input.target },
    score: scoreResourceResult(item, input),
  }))
  const scored = scoredItems
    .filter((entry): entry is { item: ReleaseFull; score: number } => entry.score !== null)
    .sort((left, right) => right.score - left.score || (right.item.seeders ?? 0) - (left.item.seeders ?? 0))

  return uniqueById(scored.map((entry) => entry.item))
}

export function uniqueById(items: ReleaseFull[]): ReleaseFull[] {
  const seen = new Set<string>()
  const unique: ReleaseFull[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    unique.push(item)
  }
  return unique
}

export function uniqueReleases(items: ReleaseFull[]): ReleaseFull[] {
  const seen = new Set<string>()
  const unique: ReleaseFull[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    unique.push(item)
  }
  return unique
}

export function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const value of values) {
    const normalized = value?.trim()
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(normalized)
  }
  return unique
}

export function normalizeReleaseText(value: string): string {
  return normalizeTitle(
    value
      .normalize('NFKD')
      .toLowerCase()
      .replace(/['']/g, '')
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' '),
  )
}

const PERFORMANCE_MARKER =
  /\b(?:instrumentals?|karaoke|backing\s?tracks?|off\s?vocal|acapp?ella|sing\s?along|live|remix(?:es|ed)?|acoustic)\b|伴奏|纯音乐|去人声|卡拉\s?OK|现场|混音|不插电/giu

export function namesWantedPerformance(
  title: string,
  titles: readonly string[],
  normalize: (value: string) => string = normalizeReleaseText,
): boolean {
  const markers = normalize(title).match(PERFORMANCE_MARKER)
  if (!markers) return true
  const wanted = new Set(titles.flatMap((name) => normalize(name).match(PERFORMANCE_MARKER) ?? []))
  return markers.every((marker) => wanted.has(marker))
}

const BOOK_TAG =
  /^(?:ebook|epub|pdf|mobi|azw3|audiobook|有声书|m4b|m4a|mp3|unabridged|abridged|(?:1\d|20)\d{2}|\d{2,3}kbps)$/u

function bookText(value: string): string {
  return normalizeTitle(value.normalize('NFKD').replace(/[\u0300-\u036f'’]/gu, ''))
    .replace(/\baudio book\b/g, 'audiobook')
    .replace(/\b(\d{2,3}) kbps\b/g, '$1kbps')
}

export function bookReleaseTags(
  release: string,
  titles: readonly string[],
  creators?: readonly string[],
): string | null {
  const text = ` ${bookText(release)} `
  const names = titles.map(bookText).filter(Boolean)
  const credits = new Set<string>()
  for (const creator of creators ?? []) {
    const name = bookText(withoutNationalityMark(creator))
    if (!name || name === 'unknown author') continue
    credits.add(name)
    const last = name.lastIndexOf(' ')
    if (last > 0 && release.includes(',')) credits.add(`${name.slice(last + 1)} ${name.slice(0, last)}`)
  }

  const works = new Set<string>()
  if (!creators) {
    for (const name of names) works.add(name)
    const parts = release.split(/\s+(?:[-–—]|by)\s+/iu)
    if (parts.length === 2) {
      for (const part of parts) {
        if (/\b(?:collection|anthology|omnibus)\b|合集|全集|作品集/iu.test(part)) continue
        const credit = bookText(part)
          .split(' ')
          .filter((word) => !BOOK_TAG.test(word))
          .join(' ')
        if (credit) credits.add(credit)
      }
    }
  }
  for (const credit of credits) {
    for (const name of names) {
      works.add(`${credit} ${name}`)
      works.add(`${name} ${credit}`)
      works.add(`${name} by ${credit}`)
    }
  }
  for (const work of works) {
    const remainder = text.replace(` ${work} `, ' ')
    if (remainder === text) continue
    const tags = remainder.trim()
    if (!tags || tags.split(' ').every((word) => BOOK_TAG.test(word))) return tags
  }
  return null
}

function buildResourceQueries(input: ResourceDownloadSearchInput): string[] {
  const title = input.title?.trim() || input.query.trim()
  const aliases = uniqueStrings(input.aliases ?? []).slice(0, 2)
  const creators = uniqueStrings(input.creators ?? []).slice(0, 2)
  const formats = uniqueStrings(input.formats ?? []).slice(0, 2)
  const targetTerm = input.target === 'ebook' ? 'ebook' : input.target === 'audiobook' ? 'audiobook' : ''
  const primaryCreator = creators[0]

  return uniqueStrings([
    input.query,
    joinTerms([title, primaryCreator, input.year ?? undefined, formats[0] ?? targetTerm]),
    joinTerms([primaryCreator, title, input.year ?? undefined]),
    ...aliases.map((alias) => joinTerms([alias, primaryCreator, input.year ?? undefined, formats[0] ?? targetTerm])),
    ...formats.map((format) => joinTerms([title, primaryCreator, format])),
    input.narrator ? joinTerms([title, primaryCreator, input.narrator, targetTerm]) : undefined,
  ]).slice(0, 8)
}

function scoreResourceResult(item: ReleaseFull, input: ResourceDownloadSearchInput): number | null {
  const config = targetConfigs[input.target]
  const haystack = normalizeReleaseText(
    [item.title, item.fileName, item.categories.join(' ')].filter(Boolean).join(' '),
  )
  const titles = uniqueStrings([input.title || input.query, ...(input.aliases ?? [])])
  const creatorCandidates = uniqueStrings(input.creators ?? []).map(normalizeReleaseText)
  const hasCreatorInput = creatorCandidates.length > 0
  const formatCandidates = uniqueStrings([...(input.formats ?? []), ...config.formatTerms]).map(normalizeReleaseText)
  if (input.target === 'music') {
    if (!namesWantedPerformance(item.title, titles)) return null
    const titleMatch = titles.some((title) =>
      matchesTitle(haystack, normalizeReleaseText(title), creatorCandidates, input.year ?? undefined),
    )
    if (!titleMatch) return null
    if (hasCreatorInput && !creatorCandidates.some((creator) => textIncludesPhrase(haystack, creator))) return null
  } else {
    const tags = bookReleaseTags(item.title, titles, input.creators)
    const formats = input.formats?.length ? input.formats.map(bookText) : config.formatTerms
    if (!tags || !formats.some((format) => config.formatTerms.includes(format) && textIncludesPhrase(tags, format)))
      return null
  }

  const categoryMatch = hasTargetCategory(item, config)
  if (hasCategoryEvidence(item) && !categoryMatch) return null

  let score = 50
  if (categoryMatch) score += 25
  if (hasCreatorInput) score += 20
  if (input.year && haystack.includes(input.year)) score += 8
  if (formatCandidates.some((format) => textIncludesPhrase(haystack, format))) score += 10
  if (input.narrator && textIncludesPhrase(haystack, normalizeReleaseText(input.narrator))) score += 12
  score += Math.min(item.seeders ?? 0, 50) / 10

  return score >= config.minimumScore ? score : null
}

function matchesExpectedTitle(item: ReleaseFull, input: ReleaseMatchCriteria): boolean {
  if (input.kind === 'movie' && looksLikeMovieCollection(item.title)) return false

  const expectedTitles = uniqueStrings([
    input.originalTitle,
    input.localizedTitle,
    input.englishTitle,
    input.title,
    ...(input.aliases ?? []),
    stripYear(input.query),
  ])
    .map(normalizeReleaseText)
    .filter(Boolean)
  const releaseTitle = normalizeReleaseText(item.title)
  if (!expectedTitles.some((title) => releaseTitle.includes(title))) return false
  if (!input.year) return true

  return releaseTitle.includes(input.year) || !hasReleaseYear(releaseTitle)
}

function hasCategoryEvidence(item: ReleaseFull): boolean {
  return item.categoryIds.length > 0 || item.categories.length > 0
}

function hasTargetCategory(item: ReleaseFull, config: TargetConfig): boolean {
  if (item.categoryIds.some((id) => config.categories.includes(id))) return true
  const categoryText = normalizeReleaseText(item.categories.join(' '))
  return config.categoryTerms.some((term) => textIncludesPhrase(categoryText, normalizeReleaseText(term)))
}

function matchesTitle(text: string, title: string, creators: string[], year: string | undefined): boolean {
  const titleTerms = title.split(' ')
  if (titleTerms.length > 1) return textIncludesPhrase(text, title)
  if (creators.some((creator) => textIncludesPhrase(text, `${creator} ${title}`))) return true
  if (year && textIncludesPhrase(text, `${title} ${year}`)) return true
  return creators.length === 0 && textIncludesPhrase(text, title)
}

function looksLikeMovieCollection(value: string): boolean {
  const normalized = normalizeReleaseText(value)
  return normalized.includes('合集') || normalized.includes('collection')
}

function stripYear(value: string): string {
  return value.replace(/\b(19|20)\d{2}\b/g, '').trim()
}

function hasReleaseYear(value: string): boolean {
  return /\b(19|20)\d{2}\b/.test(value)
}

function parseImdbNumber(value: string | undefined): number | null {
  if (!value) return null
  const match = value.match(/^tt(\d+)$/i)
  if (!match) return null
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function joinTerms(values: Array<string | undefined | null>): string {
  return values
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .join(' ')
}

function textIncludesPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false
  if (!phrase.includes(' ')) return text.split(' ').includes(phrase)
  return text.includes(phrase)
}
