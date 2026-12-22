import { normalizeMatchName } from '@shared/media-names'
import type { StorageScanCandidateReason } from '@shared/types/library'

export const MAX_SCAN_CANDIDATES = 4

export function wholeSeriesTitles(titles: readonly string[]): string[] {
  const words = titles.map((title) =>
    title
      .split(/\s+/)
      .map((word) => normalizeMatchName(word))
      .filter(Boolean),
  )
  return titles.filter((_, index) => {
    const own = words[index]!
    if (own.length === 0) return false
    return !words.some(
      (other, otherIndex) =>
        otherIndex !== index && other.length > 0 && other.length < own.length && containsWords(own, other),
    )
  })
}

function containsWords(words: readonly string[], part: readonly string[]): boolean {
  let at = 0
  for (const word of words) {
    if (word === part[at]) at += 1
    if (at === part.length) return true
  }
  return false
}

export function titleReason(title: boolean, creator: boolean, year: boolean): StorageScanCandidateReason {
  if (title && creator) return 'title_and_creator'
  if (title && year) return 'title_and_year'
  if (title) return 'title'
  if (year) return 'year'
  return 'search'
}
