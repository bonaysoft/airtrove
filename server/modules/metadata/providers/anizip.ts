import { MetadataBusyError, ResourceUpstreamError } from '@server/kernel/errors'
import { fetchMetadata, type MetadataDestination } from '../gateways/airmeta-transport'
import { throwIfMetadataBusy } from '../gateways/metadata-cloud'
import type { AnimeAiring, AnimeEpisodeProvider, AnimeSeries } from '../ports'

const TIMEOUT_MS = 4000

interface AniZipEpisode {
  absoluteEpisodeNumber?: number
  airDate?: string
}

export function createAniZipEpisodes(destination?: MetadataDestination): AnimeEpisodeProvider {
  return {
    async series(baseUrl, tmdbId): Promise<AnimeSeries | null> {
      const url = `${baseUrl}/mappings?themoviedb_id=${tmdbId}`
      let response: Response
      try {
        response = await fetchMetadata(destination, url, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
      } catch (error) {
        throw new ResourceUpstreamError('ani.zip could not be reached.', { cause: error })
      }
      await throwIfMetadataBusy(response, url, destination)
      if (response.status === 404) {
        await response.body?.cancel()
        return null
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new ResourceUpstreamError(`ani.zip request failed: ${response.status}`)
      }
      const payload = (await response.json().catch(() => null)) as {
        episodes?: Record<string, AniZipEpisode>
        titles?: unknown
      } | null
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new ResourceUpstreamError('ani.zip answered an unreadable body.')
      }
      const titles = readTitles(payload.titles)
      const raw = payload.episodes
      const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.values(raw) : []
      const episodes = entries.filter(
        (episode): episode is Required<AniZipEpisode> =>
          typeof episode?.absoluteEpisodeNumber === 'number' && /^\d{4}-\d{2}-\d{2}$/.test(episode.airDate ?? ''),
      )
      const airings = new Map<number, AnimeAiring>()
      for (const episode of episodes) {
        const sameDayBefore = episodes.filter(
          (other) => other.airDate === episode.airDate && other.absoluteEpisodeNumber < episode.absoluteEpisodeNumber,
        ).length
        airings.set(episode.absoluteEpisodeNumber, { date: episode.airDate, sameDayBefore })
      }
      return { titles, airings }
    },
    async airings(baseUrl, tmdbId) {
      return (await this.series(baseUrl, tmdbId))?.airings ?? null
    },
    async airing(baseUrl, tmdbId, absoluteNumber) {
      try {
        const airings = await this.airings(baseUrl, tmdbId)
        return airings?.get(absoluteNumber) ?? null
      } catch (error) {
        if (error instanceof MetadataBusyError) throw error
        return null
      }
    },
  }
}

function readTitles(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  return Object.values(raw).filter((value): value is string => typeof value === 'string' && value.trim() !== '')
}

export const aniZipEpisodes = createAniZipEpisodes()
