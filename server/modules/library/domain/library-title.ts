import type { MediaKind } from '@shared/types/common'
import type { LibraryTitleKind, LibraryTitleSort } from '@shared/types/library'

const ANIMATION_GENRES = new Set([
  'animation',
  '动画',
  '動畫',
  '动漫',
  'アニメーション',
  '애니메이션',
  'animación',
  'animação',
])

const ANIME_GENRES = new Set(['Animation', '动画'])

export function isAnime(title: { language: string | null; genres: readonly string[] }): boolean {
  return title.language === 'JA' && title.genres.some((genre) => ANIME_GENRES.has(genre))
}

export function hasChinese(value: string): boolean {
  return /[一-鿿]/.test(value) && !/[぀-ヿ]/.test(value)
}

export function isAnimation(genres: readonly string[]): boolean {
  return genres.some((genre) => ANIMATION_GENRES.has(genre.trim().toLowerCase()))
}

export function matchesLibraryKind(title: { kind: MediaKind; anime: boolean }, kind: LibraryTitleKind): boolean {
  if (kind === 'all') return true
  if (kind === 'anime') return title.anime
  return !title.anime && title.kind === kind
}

export interface SortableLibraryTitle {
  addedAt: number
  title: string | null
  rating: number | null
}

export function compareLibraryTitles(sort: LibraryTitleSort) {
  return (a: SortableLibraryTitle, b: SortableLibraryTitle): number => {
    const newest = b.addedAt - a.addedAt
    if (sort === 'rating') return (b.rating ?? -1) - (a.rating ?? -1) || newest
    if (sort === 'title') {
      if (a.title === null || b.title === null) return (a.title === null ? 1 : 0) - (b.title === null ? 1 : 0) || newest
      return a.title.localeCompare(b.title) || newest
    }
    return newest
  }
}

export const NEW_EPISODES_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export interface IndexedEpisodeFile {
  seasonNumber: number | null
  episodeNumber: number | null
  createdAt: number
}

export function latestEpisodeAddition(
  files: readonly IndexedEpisodeFile[],
): { seasonNumber: number; episodeCount: number } | null {
  const episodes = files.filter(
    (file): file is IndexedEpisodeFile & { seasonNumber: number; episodeNumber: number } =>
      file.seasonNumber !== null && file.episodeNumber !== null,
  )
  const newest = episodes.reduce<(typeof episodes)[number] | null>(
    (latest, file) => (latest === null || file.createdAt > latest.createdAt ? file : latest),
    null,
  )
  if (!newest) return null
  const since = newest.createdAt - NEW_EPISODES_WINDOW_MS
  if (!episodes.some((file) => file.createdAt < since)) return null
  const added = new Set(
    episodes
      .filter((file) => file.createdAt >= since && file.seasonNumber === newest.seasonNumber)
      .map((file) => file.episodeNumber),
  )
  return { seasonNumber: newest.seasonNumber, episodeCount: added.size }
}
