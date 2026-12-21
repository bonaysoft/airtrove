import { normalizeTitle, withoutNationalityMark } from './media-names'
import type { ReleaseFull } from './types/acquisition'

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

/** [spec: indexing/anynab/searched-manually] */
export function releaseSourceLabel(release: { indexer: string; origin?: { name: string } | null }): string {
  return release.origin ? `${release.indexer} · ${release.origin.name}` : release.indexer
}
