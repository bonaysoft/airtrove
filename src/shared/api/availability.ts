import type { SeasonAvailability, TitleAvailability } from '@shared/types/views'
import { apiRequest, query } from './client'

export const AVAILABILITY_BATCH_SIZE = 50

export async function getTitleAvailability(mediaKeys: readonly string[]): Promise<TitleAvailability[]> {
  const unique = [...new Set(mediaKeys)]
  const batches: string[][] = []
  for (let start = 0; start < unique.length; start += AVAILABILITY_BATCH_SIZE) {
    batches.push(unique.slice(start, start + AVAILABILITY_BATCH_SIZE))
  }
  const pages = await Promise.all(
    batches.map((batch) =>
      apiRequest<{ items: TitleAvailability[] }>(
        `/api/availability${query({ mediaKeys: batch.join(',') })}`,
        'Failed to load availability.',
      ),
    ),
  )
  return pages.flatMap((page) => page.items)
}

export function getSeasonAvailability(tmdbId: number, seasonNumber: number): Promise<SeasonAvailability> {
  return apiRequest<SeasonAvailability>(
    `/api/availability/series/${encodeURIComponent(tmdbId)}/seasons/${encodeURIComponent(seasonNumber)}`,
    'Failed to load the season.',
  )
}
