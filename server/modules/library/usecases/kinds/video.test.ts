import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { MetadataBusyError, ResourceUpstreamError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { testMediaKinds } from '@server/test-support/media-kinds'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { StorageScanFileMedia } from '@shared/types/storage'
import { describe, expect, it, vi } from 'vitest'
import { episodeKey, movieKey, PROVIDERS, seriesKey } from '../../domain/item-keys'
import { scannedFiles } from '../../repos/scanned-files'
import type { LibraryKindDeps, ScanMemo } from './kind'

const video = testMediaKinds.video

const media = (id: number, kind: MediaSearchItem['kind'], title: string, year: string | null): MediaSearchItem => ({
  id,
  kind,
  title,
  originalTitle: title,
  overview: '',
  posterUrl: null,
  backdropUrl: null,
  releaseYear: year,
  rating: null,
  genres: [],
})

const ONE_PIECE_RESULTS = [media(111110, 'tv', 'ONE PIECE', '2023'), media(37854, 'tv', 'One Piece', '1999')]

const SCHEDULE_EPISODES = [
  { date: '2024-03-31', seasonNumber: 21, episodeNumber: 99, episodeTitle: null, seasonFinale: false },
  { date: '2024-04-07', seasonNumber: 22, episodeNumber: 1, episodeTitle: null, seasonFinale: false },
  { date: '2024-04-07', seasonNumber: 22, episodeNumber: 2, episodeTitle: null, seasonFinale: false },
]

type Airing = { date: string; sameDayBefore: number }
type AiringsRead = (baseUrl: string, tmdbId: number) => Promise<Map<number, Airing> | null>

const ONE_PIECE_AIRINGS: AiringsRead = async (_baseUrl, tmdbId) =>
  tmdbId === 37854
    ? new Map<number, Airing>([
        [1099, { date: '2024-03-31', sameDayBefore: 0 }],
        [1100, { date: '2024-04-07', sameDayBefore: 1 }],
      ])
    : null

function fakeDeps({
  listed = ['tmdb', 'anizip'],
  search = vi.fn(async (_source: unknown, title: string) => (title === 'One Piece' ? ONE_PIECE_RESULTS : [])),
  scheduleEpisodes = SCHEDULE_EPISODES,
  airings = vi.fn(ONE_PIECE_AIRINGS),
  airing = vi.fn(),
}: {
  listed?: string[]
  search?: ReturnType<typeof vi.fn>
  scheduleEpisodes?: typeof SCHEDULE_EPISODES
  airings?: ReturnType<typeof vi.fn>
  airing?: ReturnType<typeof vi.fn>
} = {}) {
  const schedule = vi.fn(async (_source: unknown, _kind: string, _id: number, range: { from: string; to: string }) => ({
    title: 'One Piece',
    posterUrl: null,
    animation: true,
    releases: [],
    externalIds: null,
    episodes: scheduleEpisodes.filter((episode) => episode.date >= range.from && episode.date <= range.to),
  }))
  const siteSettings = createMemorySiteSettings()
  const deps = {
    siteSettings,
    userSettings: createMemoryUserSettings(),
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: {
      baseUrl: (provider: string) => `https://airmeta.test/api/mirrors/${provider}`,
      providers: async () => listed,
    },
    libraryCatalog: { knows: async () => true },
    mediaProvider: { search, schedule },
    animeEpisodes: { airings, airing },
    scannedFiles,
  } as unknown as LibraryKindDeps
  return { deps, schedule, search, airings, siteSettings }
}

const seasonKey = (tmdbId: number, seasonNumber: number) => ({
  type: 'Season' as const,
  series: { provider: PROVIDERS.tmdbTv, externalId: String(tmdbId) },
  seasonNumber,
})

const scan = (
  deps: LibraryKindDeps,
  path: string,
  options: { memo?: ScanMemo; media?: StorageScanFileMedia | null } = {},
) =>
  video.library.locate(deps, {
    from: 'scan',
    collectionType: 'tvshows',
    path,
    root: '',
    directories: null,
    media: options.media ?? null,
    memo: options.memo,
  })

const archived = (overrides: Partial<ArchivedFile>): ArchivedFile => ({
  downloadId: 'download-1',
  mediaKey: 'tmdb:tv:95479',
  releaseTitle: null,
  infoHash: null,
  storageId: 'storage-1',
  objectKey: 'library/download-1/file.mkv',
  fileName: 'file.mkv',
  contentType: 'video/x-matroska',
  sizeBytes: 10,
  fileIdx: null,
  ...overrides,
})

const download = (deps: LibraryKindDeps, file: Partial<ArchivedFile>) =>
  video.library.locate(deps, { from: 'download', file: archived(file) })

describe('scanned anime episodes numbered from the start of the series', () => {
  it('files a numbered anime episode at its season and episode with the codecs the scan read [spec: library/anime-absolute-number]', async () => {
    const { deps } = fakeDeps()
    const scanned: StorageScanFileMedia = {
      width: 1920,
      height: 1080,
      durationSeconds: 1440,
      videoCodec: 'hevc',
      audioCodec: 'aac',
      audioChannels: 2,
    }
    const placed = await scan(deps, '[SubsPlease] One Piece - 1100 (1080p).mkv', { media: scanned })

    expect(placed).toEqual({
      collection: 'tvshows',
      items: [
        { key: seriesKey(37854) },
        { key: seasonKey(37854, 22), indexNumber: 22 },
        { key: episodeKey(37854, 22, 2), indexNumber: 2, parentIndexNumber: 22 },
      ],
      mediaInfo: { videoCodec: 'hevc', audioCodec: 'aac', channels: 2 },
    })
    expect(placed?.items.some((item) => item.key.type === 'Series' && item.key.externalId === '111110')).toBe(false)
  })

  it('leaves a numbered episode unidentified when ani.zip does not know its number', async () => {
    const { deps } = fakeDeps()
    expect(await scan(deps, '[SubsPlease] One Piece - 1101 (1080p).mkv')).toBeNull()
  })

  it('never places a year-dated numbered file on another year’s series, keeping the film reading’s result', async () => {
    const airings = vi.fn(async (_baseUrl: string, tmdbId: number) =>
      tmdbId === 37854 ? new Map<number, Airing>([[5, { date: '2024-04-07', sameDayBefore: 0 }]]) : null,
    )
    const { deps } = fakeDeps({ airings })
    const placed = await scan(deps, 'One Piece (2023) - 05.mkv')

    expect(placed?.collection).toBe('tvshows')
    expect(placed?.items.map((item) => item.key)).toEqual([seriesKey(111110)])
    expect(airings.mock.calls.map(([, id]) => id)).not.toContain(37854)
  })

  it('does not read ani.zip when it is not listed, and leaves the file unidentified', async () => {
    const { deps, airings } = fakeDeps({ listed: ['tmdb'] })
    expect(await scan(deps, '[SubsPlease] One Piece - 1100 (1080p).mkv')).toBeNull()
    expect(airings).not.toHaveBeenCalled()
  })

  it('files a film whose title ends in a number as that film, without reading ani.zip', async () => {
    const search = vi.fn(async (_source: unknown, title: string) =>
      title === 'Apollo - 13' ? [media(10860, 'movie', 'Apollo 13', '1995')] : [],
    )
    const { deps, airings } = fakeDeps({ search })
    const placed = await scan(deps, 'Apollo - 13.mkv')

    expect(placed).toEqual({ collection: 'movies', items: [{ key: movieKey(10860) }] })
    expect(airings).not.toHaveBeenCalled()
  })

  it('accepts a placed season only when the folders name no season or name that season', async () => {
    const { deps } = fakeDeps()
    const placed = await scan(deps, 'One Piece/Season 22/[G] One Piece - 1100.mkv')
    expect(placed?.items.at(-1)?.key).toEqual(episodeKey(37854, 22, 2))

    expect(await scan(deps, 'One Piece/Season 21/[G] One Piece - 1100.mkv')).toBeNull()
    expect(await scan(deps, 'One Piece/Specials/[G] One Piece - 1100.mkv')).toBeNull()
  })

  it('lets a busy or unreachable ani.zip fail the lookup instead of filing anything', async () => {
    const busy = fakeDeps({ airings: vi.fn(async () => Promise.reject(new MetadataBusyError(60))) })
    await expect(scan(busy.deps, '[SubsPlease] One Piece - 1100 (1080p).mkv')).rejects.toBeInstanceOf(MetadataBusyError)
    expect(await busy.siteSettings.get('metadata_busy_until')).toBeNull()

    const down = fakeDeps({
      airings: vi.fn(async () => Promise.reject(new ResourceUpstreamError('ani.zip is down.'))),
    })
    await expect(scan(down.deps, '[SubsPlease] One Piece - 1100 (1080p).mkv')).rejects.toBeInstanceOf(
      ResourceUpstreamError,
    )
  })

  it('reads ani.zip once per series and searches TMDB once for the series title across a page', async () => {
    const { deps, airings, search } = fakeDeps()
    const memo: ScanMemo = new Map()
    const first = await scan(deps, '[SubsPlease] One Piece - 1100 (1080p).mkv', { memo })
    const second = await scan(deps, '[SubsPlease] One Piece - 1099 (1080p).mkv', { memo })

    expect(first?.items.at(-1)?.key).toEqual(episodeKey(37854, 22, 2))
    expect(second?.items.at(-1)?.key).toEqual(episodeKey(37854, 21, 99))
    expect(airings.mock.calls.filter(([, id]) => id === 37854)).toHaveLength(1)
    expect(search.mock.calls.filter(([, title]) => title === 'One Piece')).toHaveLength(1)
  })

  it('leaves a numbered episode unidentified when TMDB has no episode on the day ani.zip gives', async () => {
    const { deps } = fakeDeps({ scheduleEpisodes: [SCHEDULE_EPISODES[0]!] })
    expect(await scan(deps, '[SubsPlease] One Piece - 1100 (1080p).mkv')).toBeNull()
  })
  it('places a numbered episode when its series folder names a season that includes the placed season', async () => {
    const { deps } = fakeDeps()
    for (const path of ['One Piece S22/[G] One Piece - 1100.mkv', 'One Piece Season 1-22/[G] One Piece - 1100.mkv']) {
      const placed = await scan(deps, path)
      expect(placed?.items.at(-1)?.key).toEqual(episodeKey(37854, 22, 2))
    }
  })

  it('does not place a numbered episode when a folder names another season or an unreadable season', async () => {
    const { deps } = fakeDeps()
    for (const path of [
      'One Piece S2/[G] One Piece - 1100.mkv',
      'One Piece Season 2/[G] One Piece - 1100.mkv',
      'One Piece 2nd Season/[G] One Piece - 1100.mkv',
      'One Piece 第二季/[G] One Piece - 1100.mkv',
      'One Piece Final Season/[G] One Piece - 1100.mkv',
    ]) {
      expect(await scan(deps, path)).toBeNull()
    }
  })

  it('places a numbered episode under a year-dated series folder that names no season', async () => {
    const { deps } = fakeDeps()
    const placed = await scan(deps, 'One Piece (1999)/[G] One Piece - 1100.mkv')
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(37854),
      seasonKey(37854, 22),
      episodeKey(37854, 22, 2),
    ])
  })
})

describe('downloaded anime episodes named by season and number', () => {
  const episodes = [
    { date: '2020-10-31', seasonNumber: 1, episodeNumber: 5, episodeTitle: null, seasonFinale: false },
    { date: '2024-04-07', seasonNumber: 22, episodeNumber: 1, episodeTitle: null, seasonFinale: false },
    { date: '2024-04-07', seasonNumber: 22, episodeNumber: 2, episodeTitle: null, seasonFinale: false },
  ]
  const airing = () =>
    vi.fn(async (_baseUrl: string, tmdbId: number, absolute: number) => {
      if (tmdbId === 95479 && absolute === 5) return { date: '2020-10-31', sameDayBefore: 0 }
      if (tmdbId === 37854 && absolute === 1100) return { date: '2024-04-07', sameDayBefore: 1 }
      return null
    })
  const depsFor = () => fakeDeps({ scheduleEpisodes: episodes, airing: airing() }).deps

  it('keeps the season the name gives instead of the season an absolute number aired in [spec: series/season-numbered-episode]', async () => {
    const deps = depsFor()
    const placed = await download(deps, {
      fileName: '[SubsPlease] Jujutsu Kaisen S2 - 05 (1080p).mkv',
      objectKey: 'library/download-1/[SubsPlease] Jujutsu Kaisen S2 - 05 (1080p).mkv',
    })
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(95479),
      seasonKey(95479, 2),
      episodeKey(95479, 2, 5),
    ])
  })

  it('keeps the season the folder gives when it differs from the season an absolute number aired in', async () => {
    const deps = depsFor()
    const placed = await download(deps, {
      fileName: '[SubsPlease] Jujutsu Kaisen - 05 (1080p).mkv',
      objectKey: 'media/Series/Jujutsu Kaisen [tmdbid-95479]/Season 2/[SubsPlease] Jujutsu Kaisen - 05 (1080p).mkv',
    })
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(95479),
      seasonKey(95479, 2),
      episodeKey(95479, 2, 5),
    ])
  })

  it('still places an absolute-numbered episode by air date when its folder names the season it aired in', async () => {
    const deps = depsFor()
    const placed = await download(deps, {
      mediaKey: 'tmdb:tv:37854',
      fileName: '[G] One Piece - 1100.mkv',
      objectKey: 'media/Series/One Piece [tmdbid-37854]/Season 22/[G] One Piece - 1100.mkv',
    })
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(37854),
      seasonKey(37854, 22),
      episodeKey(37854, 22, 2),
    ])
  })

  it('keeps the season a release title gives when the file name gives none', async () => {
    const deps = depsFor()
    const placed = await download(deps, {
      releaseTitle: '[SubsPlease] Jujutsu Kaisen S2 (1080p)',
      fileName: '[SubsPlease] Jujutsu Kaisen - 05 (1080p).mkv',
    })
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(95479),
      seasonKey(95479, 2),
      episodeKey(95479, 2, 5),
    ])
  })
})
