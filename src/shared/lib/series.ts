import { AIRING_SERIES_STATUSES } from '@shared/types/library'
import type { MediaDetails, MediaEpisode, MediaSeasonSummary } from '@shared/types/metadata'
import type { EpisodePlayback } from '@shared/types/shelf'
import type { AvailabilityRequest, MediaVersion, SeasonAvailability, TitleAvailability } from '@shared/types/views'
import { episodeWatchPath } from '@/shared/lib/episode-play'
import { canResume } from '@/shared/lib/players'
import { canPlayInBrowser, chosenVersion, type TitleAction, titleAction } from '@/shared/lib/title-action'

const AIRING_STATUSES = new Set(AIRING_SERIES_STATUSES)

export function isAiring(media: Pick<MediaDetails, 'status'>): boolean {
  return media.status !== null && AIRING_STATUSES.has(media.status)
}

export function localToday(now = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

export function hasAired(airDate: string | null, today: string): boolean {
  return airDate !== null && airDate !== '' && airDate <= today
}

export function orderedSeasons(seasons: readonly MediaSeasonSummary[]): MediaSeasonSummary[] {
  return [...seasons].sort(
    (a, b) => (a.seasonNumber || Number.MAX_SAFE_INTEGER) - (b.seasonNumber || Number.MAX_SAFE_INTEGER),
  )
}

export function latestAiredSeason(seasons: readonly MediaSeasonSummary[], today: string): number | null {
  const aired = seasons.filter((season) => season.seasonNumber > 0 && hasAired(season.airDate, today))
  return aired.length ? Math.max(...aired.map((season) => season.seasonNumber)) : null
}

export type SeasonSummary =
  | { kind: 'notAired' }
  | { kind: 'all'; total: number }
  | { kind: 'some'; total: number; held: number }
  | { kind: 'count'; total: number | null }

export function seasonSummary(
  season: MediaSeasonSummary,
  availability: TitleAvailability | undefined,
  today: string,
): SeasonSummary {
  const held = availability?.seasons.find((item) => item.seasonNumber === season.seasonNumber)?.episodeCount ?? 0
  if (!hasAired(season.airDate, today) && held === 0) return { kind: 'notAired' }
  const total = season.episodeCount
  if (held > 0 && total !== null && held >= total) return { kind: 'all', total }
  if (held > 0) return { kind: 'some', total: total ?? held, held }
  return { kind: 'count', total }
}

export function openSeasonRequest(
  availability: TitleAvailability | undefined,
  seasonNumber: number,
): AvailabilityRequest | null {
  return (
    availability?.requests.find(
      (request) =>
        request.seasonNumber === seasonNumber && (request.status === 'pending' || request.status === 'approved'),
    ) ?? null
  )
}

export function selectedSeason(
  seasons: readonly MediaSeasonSummary[],
  asked: string | null,
  availability: TitleAvailability | undefined,
): MediaSeasonSummary | null {
  const ordered = orderedSeasons(seasons)
  if (ordered.length === 0) return null
  const askedNumber = asked !== null ? Number(asked) : Number.NaN
  const fallback = firstHeldSeason(availability) ?? ordered[0]?.seasonNumber ?? 1
  return (
    ordered.find((season) => Number.isInteger(askedNumber) && season.seasonNumber === askedNumber) ??
    ordered.find((season) => season.seasonNumber === fallback) ??
    ordered[0] ??
    null
  )
}

export function seriesSeasonAction(
  availability: TitleAvailability | undefined,
  seasonNumber: number | null,
  seasonAvailability?: SeasonAvailability,
): Extract<TitleAction, { kind: 'arriving' | 'awaitingApproval' | 'awaitingRelease' | 'get' }> {
  if (!availability) return { kind: 'get' }
  if (seasonNumber === null) {
    const action = titleAction(availability)
    if (action.kind === 'playNow' || action.kind === 'arriving') return { kind: 'arriving', progress: action.progress }
    if (action.kind === 'awaitingApproval' || action.kind === 'awaitingRelease') return action
    return { kind: 'get' }
  }
  if (seasonAvailability?.state === 'downloading') {
    return { kind: 'arriving', progress: seasonAvailability.downloads[0]?.progress ?? null }
  }
  const request = openSeasonRequest(availability, seasonNumber)
  if (request) return request.status === 'approved' ? { kind: 'awaitingRelease' } : { kind: 'awaitingApproval' }
  return { kind: 'get' }
}

export type EpisodeStatus =
  | { kind: 'watched'; version: MediaVersion | null }
  | { kind: 'resume'; version: MediaVersion; positionSeconds: number; durationSeconds: number | null }
  | { kind: 'play'; version: MediaVersion; versionCount: number }
  | { kind: 'playExternal'; version: MediaVersion; versionCount: number }
  | { kind: 'playNow'; stream: string; progress: number | null }
  | { kind: 'downloading'; progress: number | null }
  | { kind: 'queued' }
  | { kind: 'awaitingApproval' }
  | { kind: 'notAired'; airDate: string | null }
  | { kind: 'none' }

export function episodeStatus(
  episode: Pick<MediaEpisode, 'episodeNumber' | 'airDate'>,
  season: SeasonAvailability | undefined,
  today: string,
  playback?: EpisodePlayback,
  canPlay: (version: MediaVersion) => boolean = canPlayInBrowser,
): EpisodeStatus {
  const own = season?.episodes.find((item) => item.episodeNumber === episode.episodeNumber)
  const state = own?.state ?? season?.otherEpisodes ?? 'none'
  const held = state === 'available' && own ? (chosenVersion(own.versions, null, canPlay) ?? null) : null
  if (playback?.played) return { kind: 'watched', version: held }
  if (held && playback && canResume(playback.positionSeconds, playback.durationSeconds)) {
    return {
      kind: 'resume',
      version: held,
      positionSeconds: playback.positionSeconds,
      durationSeconds: playback.durationSeconds,
    }
  }
  if (held && own) {
    const versionCount = own.versions.length
    return canPlay(held)
      ? { kind: 'play', version: held, versionCount }
      : { kind: 'playExternal', version: held, versionCount }
  }
  if (state === 'downloading') {
    const download = own?.download ?? null
    const progress =
      season?.downloads.find((item) => item.id === download?.downloadId)?.progress ??
      season?.downloads[0]?.progress ??
      null
    if (download?.playable && download.links) return { kind: 'playNow', stream: download.links.stream, progress }
    return { kind: 'downloading', progress }
  }
  if (!hasAired(episode.airDate, today)) return { kind: 'notAired', airDate: episode.airDate }
  if (state === 'requested') {
    return season?.request?.status === 'pending' ? { kind: 'awaitingApproval' } : { kind: 'queued' }
  }
  return { kind: 'none' }
}

export function firstPlayableEpisode(
  season: SeasonAvailability | undefined,
  canPlay: (version: MediaVersion) => boolean = canPlayInBrowser,
): { episodeNumber: number; version: MediaVersion } | null {
  for (const episode of season?.episodes ?? []) {
    const version = chosenVersion(episode.versions, null, canPlay)
    if (episode.state === 'available' && version) return { episodeNumber: episode.episodeNumber, version }
  }
  return null
}

export interface SeriesStart {
  seasonNumber: number
  episodeNumber: number
  version: MediaVersion
  resume: boolean
}

export function seriesStart(
  input: {
    upNext: { seasonNumber: number; episodeNumber: number } | null | undefined
    upNextSeason: SeasonAvailability | undefined
    firstSeasonNumber: number | null
    firstSeason: SeasonAvailability | undefined
  },
  canPlay: (version: MediaVersion) => boolean = canPlayInBrowser,
): SeriesStart | null {
  const { upNext } = input
  if (upNext) {
    const own = input.upNextSeason?.episodes.find((item) => item.episodeNumber === upNext.episodeNumber)
    const version = own?.state === 'available' ? chosenVersion(own.versions, null, canPlay) : undefined
    if (version) return { ...upNext, version, resume: true }
  }
  if (input.firstSeasonNumber === null) return null
  const first = firstPlayableEpisode(input.firstSeason, canPlay)
  return first ? { seasonNumber: input.firstSeasonNumber, ...first, resume: false } : null
}

export function episodePlayback(
  episodes: readonly EpisodePlayback[] | undefined,
  seasonNumber: number,
  episodeNumber: number,
): EpisodePlayback | undefined {
  return episodes?.find((item) => item.seasonNumber === seasonNumber && item.episodeNumber === episodeNumber)
}

export function firstHeldSeason(availability: TitleAvailability | undefined): number | null {
  const held = (availability?.seasons ?? []).filter((season) => season.episodeCount > 0).map((s) => s.seasonNumber)
  if (held.length === 0) return null
  const numbered = held.filter((number) => number > 0)
  return numbered.length ? Math.min(...numbered) : 0
}

export function watchEpisodePath(tmdbId: number, seasonNumber: number, episodeNumber: number, versionId?: string) {
  return `${episodeWatchPath(tmdbId, seasonNumber, episodeNumber)}${versionId ? `?file=${encodeURIComponent(versionId)}` : ''}`
}
