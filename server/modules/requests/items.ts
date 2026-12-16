import type { CatalogItemType, CatalogKey } from '@server/modules/library'
import { audiobookFormat, ebookFormat, musicFormat, videoTier } from '@shared/fulfilment-rules'
import type { RequestKind } from '@shared/types/common'
import type { BookFormat } from '@shared/types/library'

const QUOTA_KINDS: Partial<Record<CatalogItemType, RequestKind>> = {
  Movie: 'movie',
  Season: 'tv',
  MusicAlbum: 'music',
  Audio: 'music',
  Book: 'book',
  AudioBook: 'book',
}

export function requestKindOf(type: CatalogItemType): RequestKind | null {
  return QUOTA_KINDS[type] ?? null
}

export function bookFormatOf(type: CatalogItemType): BookFormat | null {
  return type === 'AudioBook' ? 'audiobook' : null
}

export function releaseGrade(kind: RequestKind, title: string): string | null {
  if (kind === 'movie' || kind === 'tv') return videoTier({ title })
  if (kind === 'music') return musicFormat(title)
  return audiobookFormat(title) ?? ebookFormat(title)
}

const WORK_TYPES = new Set<CatalogItemType>(['Movie', 'Season', 'MusicAlbum', 'Audio', 'Book', 'AudioBook'])

export function workKeyOf(key: CatalogKey): string {
  if (key.type === 'Season') return `Season:${key.series.provider}:${key.series.externalId}:${key.seasonNumber}`
  if (key.type === 'Episode') {
    return `Episode:${key.series.provider}:${key.series.externalId}:${key.seasonNumber}:${key.episodeNumber}`
  }
  return `${key.type}:${key.provider}:${key.externalId}`
}

export function workTypeOf(workKey: string): CatalogItemType | null {
  const type = workKey.slice(0, workKey.indexOf(':')) as CatalogItemType
  return WORK_TYPES.has(type) ? type : null
}
