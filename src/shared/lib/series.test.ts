import type { MediaSeasonSummary } from '@shared/types/metadata'
import type { EpisodePlayback } from '@shared/types/shelf'
import type { MediaFileTech, MediaVersion, SeasonAvailability, TitleAvailability } from '@shared/types/views'
import { describe, expect, it } from 'vitest'
import {
  episodePlayback,
  episodeStatus,
  firstHeldSeason,
  firstPlayableEpisode,
  hasAired,
  isAiring,
  latestAiredSeason,
  localToday,
  openSeasonRequest,
  orderedSeasons,
  seasonSummary,
  selectedSeason,
  seriesSeasonAction,
  seriesStart,
  watchEpisodePath,
} from './series'

const today = '2026-12-02'
const plays = () => true
const mp4: MediaFileTech = {
  container: 'mp4',
  videoCodec: 'h264',
  audioCodec: 'aac',
  audioChannels: null,
  hdr: null,
  bitDepth: null,
}

describe('series helpers', () => {
  it('knows an airing series by its TMDB status', () => {
    expect(isAiring({ status: 'Returning Series' })).toBe(true)
    expect(isAiring({ status: 'In Production' })).toBe(true)
    expect(isAiring({ status: 'Ended' })).toBe(false)
    expect(isAiring({ status: null })).toBe(false)
  })

  it('reads dates as the reader sees them', () => {
    expect(localToday(new Date(2026, 0, 5))).toBe('2026-01-05')
    expect(hasAired('2026-12-02', today)).toBe(true)
    expect(hasAired('2026-12-03', today)).toBe(false)
    expect(hasAired(null, today)).toBe(false)
    expect(hasAired('', today)).toBe(false)
  })

  it('orders seasons with specials last and finds the newest aired one', () => {
    const seasons = [season(0, '2020-01-01'), season(2, '2024-01-01'), season(1, '2022-01-01'), season(3, '2027-01-01')]
    expect(orderedSeasons(seasons).map((item) => item.seasonNumber)).toEqual([1, 2, 3, 0])
    expect(latestAiredSeason(seasons, today)).toBe(2)
    expect(latestAiredSeason([season(1, null)], today)).toBeNull()
  })

  it('sums a season up for its tab [spec: series/seasons]', () => {
    const availability = title({
      seasons: [
        { seasonNumber: 1, episodeCount: 9 },
        { seasonNumber: 2, episodeCount: 6 },
      ],
    })
    expect(seasonSummary(season(1, '2022-02-18', 9), availability, today)).toEqual({ kind: 'all', total: 9 })
    expect(seasonSummary(season(2, '2025-01-17', 10), availability, today)).toEqual({
      kind: 'some',
      total: 10,
      held: 6,
    })
    expect(seasonSummary(season(3, null, null), availability, today)).toEqual({ kind: 'notAired' })
    expect(seasonSummary(season(4, '2026-01-01', 8), availability, today)).toEqual({ kind: 'count', total: 8 })
    expect(seasonSummary(season(5, '2026-01-01', null), undefined, today)).toEqual({ kind: 'count', total: null })
    expect(
      seasonSummary(season(6, '2026-01-01', null), title({ seasons: [{ seasonNumber: 6, episodeCount: 3 }] }), today),
    ).toEqual({ kind: 'some', total: 3, held: 3 })
  })

  it('finds open requests', () => {
    const availability = title({
      requests: [
        { id: 'r-1', status: 'approved', seasonNumber: 1, rejectionReason: null },
        { id: 'r-2', status: 'rejected', seasonNumber: 2, rejectionReason: 'no' },
        { id: 'r-3', status: 'completed', seasonNumber: 3, rejectionReason: null },
      ],
    })
    expect(openSeasonRequest(availability, 1)?.id).toBe('r-1')
    expect(openSeasonRequest(availability, 2)).toBeNull()
    expect(openSeasonRequest(availability, 3)).toBeNull()
    expect(openSeasonRequest(undefined, 1)).toBeNull()
  })

  it('picks the selected season and resolves its own primary request state', () => {
    const seasons = [season(0, '2020-01-01'), season(1, '2022-02-18'), season(2, '2025-01-17'), season(3, '2026-01-17')]
    expect(selectedSeason([], null, undefined)).toBeNull()
    expect(selectedSeason(seasons, '3', undefined)?.seasonNumber).toBe(3)
    expect(
      selectedSeason(seasons, null, title({ seasons: [{ seasonNumber: 2, episodeCount: 3 }] }))?.seasonNumber,
    ).toBe(2)
    expect(selectedSeason(seasons, '99', undefined)?.seasonNumber).toBe(1)

    const requested = title({
      state: 'requested',
      requests: [
        { id: 'r-1', status: 'pending', seasonNumber: 1, rejectionReason: null },
        { id: 'r-2', status: 'approved', seasonNumber: 2, rejectionReason: null },
      ],
    })
    expect(seriesSeasonAction(undefined, 1)).toEqual({ kind: 'get' })
    expect(seriesSeasonAction(requested, 1)).toEqual({ kind: 'awaitingApproval' })
    expect(seriesSeasonAction(requested, 2)).toEqual({ kind: 'awaitingRelease' })
    expect(seriesSeasonAction(requested, 3)).toEqual({ kind: 'get' })
    expect(
      seriesSeasonAction(
        title({ state: 'downloading' }),
        1,
        seasonAvailability({ state: 'downloading', downloads: [download('dl-1', 0.4)] }),
      ),
    ).toEqual({ kind: 'arriving', progress: 0.4 })
    expect(seriesSeasonAction(title({ state: 'downloading' }), 3, seasonAvailability({ state: 'none' }))).toEqual({
      kind: 'get',
    })
    expect(seriesSeasonAction(requested, null)).toEqual({ kind: 'awaitingApproval' })
  })

  it('gives every episode its own state [spec: series/episode-states]', () => {
    const v = version('f-1')
    const data = seasonAvailability({
      episodes: [
        { episodeNumber: 1, state: 'available', versions: [v, version('f-2')], download: null },
        {
          episodeNumber: 2,
          state: 'downloading',
          versions: [],
          download: { downloadId: 'dl-1', fileIdx: 3, playable: true, links: { stream: '/stream/3' } },
        },
        {
          episodeNumber: 3,
          state: 'downloading',
          versions: [],
          download: { downloadId: 'dl-1', fileIdx: 4, playable: false, links: null },
        },
      ],
      downloads: [download('dl-1', 0.4)],
      otherEpisodes: 'requested',
      request: { id: 'r-1', status: 'approved', seasonNumber: 1, rejectionReason: null },
    })
    expect(episodeStatus(episode(1), data, today, undefined, plays)).toEqual({
      kind: 'play',
      version: v,
      versionCount: 2,
    })
    expect(episodeStatus(episode(1), data, today, undefined, () => false)).toEqual({
      kind: 'playExternal',
      version: v,
      versionCount: 2,
    })
    expect(episodeStatus(episode(2), data, today)).toEqual({ kind: 'playNow', stream: '/stream/3', progress: 0.4 })
    expect(episodeStatus(episode(3), data, today)).toEqual({ kind: 'downloading', progress: 0.4 })
    expect(episodeStatus(episode(4), data, today)).toEqual({ kind: 'queued' })
    expect(episodeStatus(episode(5, '2027-01-01'), data, today)).toEqual({ kind: 'notAired', airDate: '2027-01-01' })

    const pending = {
      ...data,
      request: { ...(data.request as NonNullable<SeasonAvailability['request']>), status: 'pending' as const },
    }
    expect(episodeStatus(episode(4), pending, today)).toEqual({ kind: 'awaitingApproval' })
    expect(episodeStatus(episode(4), undefined, today)).toEqual({ kind: 'none' })

    const pack = seasonAvailability({ otherEpisodes: 'downloading', downloads: [] })
    expect(episodeStatus(episode(7), pack, today)).toEqual({ kind: 'downloading', progress: null })
  })

  it('puts Watched and Resume before the library state [spec: playback/resume]', () => {
    const v = version('f-1')
    const data = seasonAvailability({
      episodes: [
        { episodeNumber: 1, state: 'available', versions: [v], download: null },
        { episodeNumber: 2, state: 'available', versions: [v], download: null },
      ],
    })
    const place = (episodeNumber: number, positionSeconds: number, played = false): EpisodePlayback => ({
      seasonNumber: 1,
      episodeNumber,
      positionSeconds,
      durationSeconds: 50 * 60,
      played,
    })
    expect(episodeStatus(episode(1), data, today, place(1, 0, true))).toEqual({ kind: 'watched', version: v })
    expect(episodeStatus(episode(9), data, today, place(9, 0, true))).toEqual({ kind: 'watched', version: null })
    expect(episodeStatus(episode(2), data, today, place(2, 27 * 60))).toEqual({
      kind: 'resume',
      version: v,
      positionSeconds: 27 * 60,
      durationSeconds: 50 * 60,
    })
    expect(episodeStatus(episode(2), data, today, place(2, 10), plays)).toMatchObject({ kind: 'play' })
    expect(episodePlayback([place(1, 0, true), place(2, 60)], 1, 2)).toEqual(place(2, 60))
    expect(episodePlayback(undefined, 1, 2)).toBeUndefined()
  })

  it('starts Play where the member goes on, else at the first episode in the library [spec: playback/resume]', () => {
    const v = version('f-1')
    const s1 = seasonAvailability({
      episodes: [{ episodeNumber: 1, state: 'available', versions: [v], download: null }],
    })
    const s2 = seasonAvailability({
      seasonNumber: 2,
      episodes: [
        { episodeNumber: 3, state: 'available', versions: [v], download: null },
        { episodeNumber: 4, state: 'downloading', versions: [], download: null },
      ],
    })
    const first = { firstSeasonNumber: 1, firstSeason: s1 }
    expect(seriesStart({ upNext: { seasonNumber: 2, episodeNumber: 3 }, upNextSeason: s2, ...first })).toEqual({
      seasonNumber: 2,
      episodeNumber: 3,
      version: v,
      resume: true,
    })
    expect(seriesStart({ upNext: { seasonNumber: 2, episodeNumber: 4 }, upNextSeason: s2, ...first })).toEqual({
      seasonNumber: 1,
      episodeNumber: 1,
      version: v,
      resume: false,
    })
    expect(seriesStart({ upNext: null, upNextSeason: undefined, ...first })).toMatchObject({ resume: false })
    expect(
      seriesStart({ upNext: null, upNextSeason: undefined, firstSeasonNumber: null, firstSeason: undefined }),
    ).toBeNull()
  })

  it('finds the episode Play starts with', () => {
    const v = version('f-1')
    expect(
      firstPlayableEpisode(
        seasonAvailability({
          episodes: [
            { episodeNumber: 1, state: 'downloading', versions: [], download: null },
            { episodeNumber: 2, state: 'available', versions: [v], download: null },
          ],
        }),
      ),
    ).toEqual({ episodeNumber: 2, version: v })
    expect(firstPlayableEpisode(undefined)).toBeNull()
    expect(
      firstHeldSeason(
        title({
          seasons: [
            { seasonNumber: 0, episodeCount: 1 },
            { seasonNumber: 3, episodeCount: 2 },
            { seasonNumber: 2, episodeCount: 1 },
          ],
        }),
      ),
    ).toBe(2)
    expect(firstHeldSeason(title({ seasons: [{ seasonNumber: 0, episodeCount: 1 }] }))).toBe(0)
    expect(firstHeldSeason(undefined)).toBeNull()
  })

  it('builds the episode player address', () => {
    expect(watchEpisodePath(95396, 1, 3)).toBe('/watch/tv/95396/1/3')
    expect(watchEpisodePath(95396, 1, 3, 'f 1')).toBe('/watch/tv/95396/1/3?file=f%201')
  })
})

function season(seasonNumber: number, airDate: string | null, episodeCount: number | null = 10): MediaSeasonSummary {
  return {
    id: seasonNumber,
    seasonNumber,
    title: `Season ${seasonNumber}`,
    overview: '',
    posterUrl: null,
    airDate,
    episodeCount,
    rating: null,
  }
}

function episode(episodeNumber: number, airDate: string | null = '2025-01-01') {
  return { episodeNumber, airDate }
}

function title(overrides: Partial<TitleAvailability>): TitleAvailability {
  return {
    mediaKey: 'tmdb:tv:95396',
    kind: 'tv',
    state: 'none',
    versions: [],
    seasons: [],
    downloads: [],
    requests: [],
    ...overrides,
  }
}

function seasonAvailability(overrides: Partial<SeasonAvailability>): SeasonAvailability {
  return {
    mediaKey: 'tmdb:tv:95396',
    seasonNumber: 1,
    state: 'none',
    episodes: [],
    otherEpisodes: 'none',
    unplacedFiles: [],
    downloads: [],
    request: null,
    ...overrides,
  }
}

function version(id: string): MediaVersion {
  return {
    id,
    fileName: `${id}.mp4`,
    sizeBytes: 1,
    quality: { resolution: '1080p', source: 'webdl' },
    tech: mp4,
    seasonNumber: 1,
    episodeNumber: 1,
    locations: [],
    links: { stream: `/api/media-files/${id}/stream` },
  }
}

function download(id: string, progress: number) {
  return {
    id,
    status: 'running' as const,
    stage: 'downloading' as const,
    downloadedBytes: 4,
    totalBytes: 10,
    progress,
    playable: true,
    links: { files: `/api/downloads/${id}/files` },
  }
}
