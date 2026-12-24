import type { RecentLibraryTitle } from '@shared/types/library'
import type { ContinueWatchingItem } from '@shared/types/shelf'
import { episodeWatchPath } from '@/shared/lib/episode-play'
import { timeLeft } from '@/shared/lib/players'

type Translate = (key: string, options?: Record<string, unknown>) => string

const DAY_MS = 24 * 60 * 60 * 1000

export function continueWatchingPath(item: ContinueWatchingItem): string {
  if (item.kind === 'episode' && item.seasonNumber !== null && item.episodeNumber !== null) {
    return episodeWatchPath(item.tmdbId, item.seasonNumber, item.episodeNumber)
  }
  return `/watch/movie/${item.tmdbId}`
}

export function continueWatchingTitlePath(item: ContinueWatchingItem): string {
  return item.kind === 'movie' ? `/movies/${item.tmdbId}` : `/series/${item.tmdbId}`
}

export function watchedPercent(item: Pick<ContinueWatchingItem, 'positionSeconds' | 'durationSeconds'>): number {
  if (!item.durationSeconds) return 0
  return Math.min(100, Math.max(0, Math.round((item.positionSeconds / item.durationSeconds) * 100)))
}

export function timeLeftLabel(
  item: Pick<ContinueWatchingItem, 'positionSeconds' | 'durationSeconds'>,
  t: Translate,
): string | null {
  if (!item.durationSeconds) return null
  const left = timeLeft(item.positionSeconds, item.durationSeconds)
  return left.hours ? t('timeHoursMinutes', left) : t('timeMinutes', left)
}

export function continueWatchingLine(item: ContinueWatchingItem, t: Translate): string {
  const parts: string[] = []
  if (item.kind === 'episode' && item.seasonNumber !== null && item.episodeNumber !== null) {
    parts.push(t('homeEpisodeShort', { season: item.seasonNumber, episode: item.episodeNumber }))
  }
  const left = timeLeftLabel(item, t)
  if (left) parts.push(t('homeTimeLeft', { left }))
  return parts.join(' · ')
}

export function recentlyAddedLine(
  title: Pick<RecentLibraryTitle, 'addedAt' | 'newEpisodes'>,
  t: Translate,
  now: Date = new Date(),
): string {
  if (title.newEpisodes) {
    return t('homeNewEpisodes', {
      season: title.newEpisodes.seasonNumber,
      count: title.newEpisodes.episodeCount,
    })
  }
  return addedWhen(new Date(title.addedAt), now, t)
}

function addedWhen(added: Date, now: Date, t: Translate): string {
  const days = Math.round((startOfDay(now) - startOfDay(added)) / DAY_MS)
  if (days <= 0) return t('homeAddedToday')
  if (days === 1) return t('homeAddedYesterday')
  if (days < 7) return t('homeAddedDaysAgo', { count: days })
  if (days < 14) return t('homeAddedLastWeek')
  return t('homeAddedOn', { month: added.getMonth() + 1, day: added.getDate() })
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export const TOP_RATED_COLLECTION = 'smart-top-rated'

export const TOP_RATED_MIN = 8
