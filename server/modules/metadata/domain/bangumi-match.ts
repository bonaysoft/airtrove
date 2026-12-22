import { normalizeMatchName } from '@shared/media-names'

export interface BangumiMatchSubject {
  name: string
  nameCn: string | null
  aliases?: string[]
  releaseYear?: number
}

export interface BangumiMatchQuery {
  originalTitle: string
  releaseYear?: string | number | null
}

export function matchesBangumiSubject(subject: BangumiMatchSubject, query: BangumiMatchQuery): boolean {
  const wanted = normalizeMatchName(query.originalTitle)
  if (!wanted) return false
  const names = [subject.name, subject.nameCn ?? '', ...(subject.aliases ?? [])]
  if (!names.some((name) => normalizeMatchName(name) === wanted)) return false
  const wantedYear = matchYear(query.releaseYear)
  const subjectYear = matchYear(subject.releaseYear)
  if (wantedYear === null || subjectYear === null) return true
  return Math.abs(wantedYear - subjectYear) <= 1
}

function matchYear(value: string | number | null | undefined): number | null {
  if (typeof value === 'string') return /^\d{4}$/.test(value) ? Number(value) : null
  return typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 9999 ? value : null
}
