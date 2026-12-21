import type { SourceTarget } from '@server/modules/metadata'
import { resolveSourceTarget } from '@server/modules/metadata'
import type { FulfilmentTarget, ReleaseSubject } from '@shared/fulfilment-rules'
import { uniqueStrings } from '@shared/indexer-search'
import { seasonSearchToken } from '@shared/release-season'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { IndexerSearchInput, SearchIntent } from '../ports'
import type { AcquisitionKindDeps, TitleCardRead } from './kinds/kind'

type Deps = AcquisitionKindDeps

const SEARCH_LANGUAGE = 'en-US'

export interface VideoSearchPlan {
  target: FulfilmentTarget
  inputs: IndexerSearchInput[]
  summary: MediaSearchItem
}

export interface VideoWanted {
  seasonNumber?: number | null
  episodeNumber?: number | null
  episodeCount?: number | null
}

export async function videoSearchPlan(
  deps: Deps,
  titleCard: TitleCardRead,
  title: { kind: 'movie' | 'tv'; tmdbId: number; imdbId?: string | null },
  wanted: VideoWanted = {},
): Promise<VideoSearchPlan> {
  const source = await resolveSourceTarget(deps, 'tmdb')
  const english = englishSource(source)
  const [summary, englishSummary, imdbId] = await Promise.all([
    titleCard(deps, title),
    english === source ? null : deps.mediaProvider.summary(english, title.kind, title.tmdbId),
    title.imdbId ?? deps.mediaProvider.imdbId(source, title.kind, title.tmdbId).catch(() => null),
  ])
  const searchTitles = uniqueStrings([englishSummary?.title ?? summary.title, summary.title])
  const year = englishSummary?.releaseYear ?? summary.releaseYear
  const subject: ReleaseSubject = {
    titles: uniqueStrings([...searchTitles, summary.originalTitle, englishSummary?.originalTitle]),
    year,
    imdbId: imdbId ?? null,
    tmdbId: title.tmdbId,
  }
  const input = (query: string, intent: Extract<SearchIntent, { kind: 'movie' | 'tv' }>): IndexerSearchInput => ({
    intent,
    query,
    title: searchTitles[0],
    names: subject.titles,
    ...(intent.title === searchTitles[0] ? {} : { alternateName: true }),
    year: year ?? undefined,
    kind: title.kind,
    tmdbId: title.tmdbId,
    ...(subject.imdbId ? { imdbId: subject.imdbId } : {}),
  })

  if (title.kind === 'movie') {
    return {
      summary,
      target: { kind: 'movie', subject },
      inputs: searchTitles.map((name) => input(year ? `${name} ${year}` : name, { kind: 'movie', title: name })),
    }
  }
  const season = wanted.seasonNumber ?? 1
  const episode = wanted.episodeNumber ?? null
  const episodeCount = wanted.episodeCount ?? (await seasonEpisodeCount(deps, source, title.tmdbId, season))
  const seasonToken = seasonSearchToken(season)
  const episodeQueries = episode
    ? searchTitles.map((name) =>
        input(`${name} ${seasonToken}E${String(episode).padStart(2, '0')}`, {
          kind: 'tv',
          title: name,
          season,
          episode,
        }),
      )
    : []
  return {
    summary,
    target: { kind: 'tv', seasonNumber: season, episodeNumber: episode, episodeCount, subject },
    inputs: [
      ...episodeQueries,
      ...searchTitles.map((name) => input(`${name} ${seasonToken}`, { kind: 'tv', title: name, season })),
    ],
  }
}

function englishSource(source: SourceTarget): SourceTarget {
  if (source.language.toLowerCase().startsWith('en') && !source.originalLanguage) return source
  return { ...source, language: SEARCH_LANGUAGE, originalLanguage: false }
}

async function seasonEpisodeCount(
  deps: Deps,
  source: SourceTarget,
  tmdbId: number,
  season: number,
): Promise<number | null> {
  try {
    const details = await deps.mediaProvider.season(source, tmdbId, season)
    return details.episodeCount ?? details.episodes.length ?? null
  } catch {
    return null
  }
}
