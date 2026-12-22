import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { MetadataBusyError, ResourceUpstreamError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { testMediaKinds } from '@server/test-support/media-kinds'
import type { MediaDetails, MediaSearchItem } from '@shared/types/metadata'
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

describe('scanned anime episodes named by another of their titles', () => {
  const FRIEREN_TITLES = [
    'Sousou no Frieren',
    '葬送のフリーレン',
    'Frieren: Beyond Journey`s End',
    'Frieren',
    '葬送的芙莉莲',
  ]
  const FRIEREN: MediaSearchItem = {
    id: 209867,
    kind: 'tv',
    title: '葬送的芙莉莲',
    originalTitle: '葬送のフリーレン',
    overview: '',
    posterUrl: null,
    backdropUrl: null,
    releaseYear: '2023',
    rating: null,
    genres: ['动画', '动作冒险', '剧情'],
  }
  const FRIEREN_EPISODES = [
    { date: '2023-10-20', seasonNumber: 1, episodeNumber: 7, episodeTitle: null, seasonFinale: false },
  ]
  const FRIEREN_AIRINGS = new Map<number, Airing>([[7, { date: '2023-10-20', sameDayBefore: 0 }]])

  function frierenDeps({
    series = vi.fn(async () => ({ titles: FRIEREN_TITLES, airings: FRIEREN_AIRINGS })),
    airings = vi.fn(async () => null),
    airing = vi.fn(),
    listed = ['tmdb', 'anizip'],
    results = [FRIEREN],
    titles = ['Frieren'],
    scheduleEpisodes = FRIEREN_EPISODES,
  }: {
    series?: ReturnType<typeof vi.fn>
    airings?: ReturnType<typeof vi.fn>
    airing?: ReturnType<typeof vi.fn>
    listed?: string[]
    results?: MediaSearchItem[]
    titles?: string[]
    scheduleEpisodes?: typeof FRIEREN_EPISODES
  } = {}) {
    const search = vi.fn(async (_source: unknown, title: string) =>
      titles.some((part) => title.includes(part)) ? results : [],
    )
    const { deps } = fakeDeps({ listed, search, scheduleEpisodes, airings, airing })
    deps.animeEpisodes = { series, airings, airing } as unknown as LibraryKindDeps['animeEpisodes']
    return { deps, series, airings, airing, search }
  }

  it('identifies an anime file named by its romaji title [spec: series/anime-other-titles]', async () => {
    const { deps, series, airings } = frierenDeps()
    const placed = await scan(deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')

    expect(placed).toEqual({
      collection: 'tvshows',
      items: [
        { key: seriesKey(209867) },
        { key: seasonKey(209867, 1), indexNumber: 1 },
        { key: episodeKey(209867, 1, 7), indexNumber: 7, parentIndexNumber: 1 },
      ],
    })
    expect(airings).not.toHaveBeenCalled()
    expect(series).toHaveBeenCalledTimes(1)
  })

  it('identifies a season-named anime file named by its romaji title', async () => {
    const { deps } = frierenDeps()
    const placed = await scan(deps, 'Sousou no Frieren S01E07.mkv')
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(209867),
      seasonKey(209867, 1),
      episodeKey(209867, 1, 7),
    ])
  })

  it('matches the anime by its other titles from ani.zip', async () => {
    const { deps } = frierenDeps()
    for (const path of ['Frieren - 07.mkv', "Frieren Beyond Journey's End - 07.mkv"]) {
      const placed = await scan(deps, path)
      expect(placed?.items.map((item) => item.key)).toEqual([
        seriesKey(209867),
        seasonKey(209867, 1),
        episodeKey(209867, 1, 7),
      ])
    }
  })

  it('leaves a name that equals none of the titles unidentified', async () => {
    const { deps } = frierenDeps()
    expect(await scan(deps, 'Sousou no Frieren Mini - 07.mkv')).toBeNull()
  })

  it('leaves the file unidentified when ani.zip knows no such episode number', async () => {
    const { deps } = frierenDeps()
    expect(await scan(deps, '[SubsPlease] Sousou no Frieren - 99 (1080p).mkv')).toBeNull()
  })

  it('requires the year a file gives to match the anime it names', async () => {
    const { deps } = frierenDeps()
    const placed = await scan(deps, 'Sousou no Frieren (2023) - 07.mkv')
    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(209867),
      seasonKey(209867, 1),
      episodeKey(209867, 1, 7),
    ])
    expect(await scan(deps, 'Sousou no Frieren (2011) - 07.mkv')).toBeNull()
  })

  it('reads ani.zip once for the series across a page of files', async () => {
    const series = vi.fn(async (_baseUrl: string, _tmdbId: number) => ({
      titles: FRIEREN_TITLES,
      airings: new Map<number, Airing>([
        [7, { date: '2023-10-20', sameDayBefore: 0 }],
        [8, { date: '2023-10-20', sameDayBefore: 1 }],
      ]),
    }))
    const { deps, airings } = frierenDeps({
      series,
      scheduleEpisodes: [
        ...FRIEREN_EPISODES,
        { date: '2023-10-20', seasonNumber: 1, episodeNumber: 8, episodeTitle: null, seasonFinale: false },
      ],
    })
    const memo: ScanMemo = new Map()
    const first = await scan(deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv', { memo })
    const second = await scan(deps, '[SubsPlease] Sousou no Frieren - 08 (1080p).mkv', { memo })

    expect(first?.items.at(-1)?.key).toEqual(episodeKey(209867, 1, 7))
    expect(second?.items.at(-1)?.key).toEqual(episodeKey(209867, 1, 8))
    expect(series.mock.calls.filter(([, id]) => id === 209867)).toHaveLength(1)
    expect(series).toHaveBeenCalledTimes(1)
    expect(airings).not.toHaveBeenCalled()
  })

  it('keeps placing a file whose name matches TMDB’s own title without asking ani.zip for titles', async () => {
    const onePiece = [media(111110, 'tv', 'ONE PIECE', '2023'), media(37854, 'tv', 'One Piece', '1999')].map(
      (item) => ({
        ...item,
        genres: ['Animation'],
      }),
    )
    const { deps, series } = frierenDeps({
      results: onePiece,
      titles: ['One Piece'],
      scheduleEpisodes: SCHEDULE_EPISODES,
      airings: vi.fn(ONE_PIECE_AIRINGS),
    })
    const placed = await scan(deps, '[SubsPlease] One Piece - 1100 (1080p).mkv')

    expect(placed?.items.map((item) => item.key)).toEqual([
      seriesKey(37854),
      seasonKey(37854, 22),
      episodeKey(37854, 22, 2),
    ])
    expect(series).not.toHaveBeenCalled()
  })

  it('does not ask ani.zip for a candidate it cannot help with', async () => {
    const drama = frierenDeps({ results: [{ ...FRIEREN, genres: ['剧情'] }] })
    expect(await scan(drama.deps, 'Sousou no Frieren S01E07.mkv')).toBeNull()
    expect(drama.series).not.toHaveBeenCalled()

    const film = frierenDeps({ results: [{ ...FRIEREN, kind: 'movie', genres: ['Animation'] }] })
    expect(await scan(film.deps, 'Sousou no Frieren S01E07.mkv')).toBeNull()
    expect(film.series).not.toHaveBeenCalled()
  })

  it('does not read ani.zip when it is not listed', async () => {
    const { deps, series } = frierenDeps({ listed: ['tmdb'] })
    expect(await scan(deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')).toBeNull()
    expect(series).not.toHaveBeenCalled()
  })

  it('lets a busy or unreachable ani.zip fail the lookup', async () => {
    const busy = frierenDeps({
      series: vi.fn(async () => {
        throw new MetadataBusyError(60)
      }),
    })
    await expect(scan(busy.deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')).rejects.toBeInstanceOf(
      MetadataBusyError,
    )
    const down = frierenDeps({
      series: vi.fn(async () => {
        throw new ResourceUpstreamError('ani.zip is down.')
      }),
    })
    await expect(scan(down.deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')).rejects.toBeInstanceOf(
      ResourceUpstreamError,
    )
  })

  it('leaves the file unidentified when ani.zip does not know the series or lists no titles', async () => {
    const unknown = frierenDeps({ series: vi.fn(async () => null) })
    expect(await scan(unknown.deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')).toBeNull()

    const untitled = frierenDeps({ series: vi.fn(async () => ({ titles: [], airings: FRIEREN_AIRINGS })) })
    expect(await scan(untitled.deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')).toBeNull()
  })

  it('keeps a folder season over the season the episode aired in', async () => {
    const { deps } = frierenDeps()
    expect(await scan(deps, 'Sousou no Frieren/Season 2/[G] Sousou no Frieren - 07.mkv')).toBeNull()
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

describe('scanned anime episodes named by the romaji title TMDB lists', () => {
  const SERIES = [
    {
      id: 85937,
      item: {
        id: 85937,
        kind: 'tv' as const,
        title: 'Demon Slayer: Kimetsu no Yaiba',
        originalTitle: '鬼滅の刃',
        overview: '',
        posterUrl: null,
        backdropUrl: null,
        releaseYear: '2019',
        rating: null,
        genres: ['Animation'],
      },
      anizip: ['KnY s1', 'Demon Slayer: Kimetsu no Yaiba', '鬼滅の刃'],
      romaji: ['Kimetsu no Yaiba'],
      date: '2019-05-04',
    },
    {
      id: 1429,
      item: {
        id: 1429,
        kind: 'tv' as const,
        title: 'Attack on Titan',
        originalTitle: '進撃の巨人',
        overview: '',
        posterUrl: null,
        backdropUrl: null,
        releaseYear: '2013',
        rating: null,
        genres: ['Animation'],
      },
      anizip: ['SnK', 'Attack on Titan', '進撃の巨人'],
      romaji: ['Shingeki no Kyojin'],
      date: '2013-05-05',
    },
    {
      id: 65930,
      item: {
        id: 65930,
        kind: 'tv' as const,
        title: 'My Hero Academia',
        originalTitle: '僕のヒーローアカデミア',
        overview: '',
        posterUrl: null,
        backdropUrl: null,
        releaseYear: '2016',
        rating: null,
        genres: ['Animation'],
      },
      anizip: ['bnha', 'My Hero Academia', '僕のヒーローアカデミア'],
      romaji: ['Boku no Hero Academia'],
      date: '2016-05-01',
    },
  ]

  function romajiDeps({
    listed = ['tmdb', 'anizip'],
    results = SERIES.map((each) => each.item),
    search,
    series,
    romajiTitles,
    airings = vi.fn(async () => null),
    airing = vi.fn(),
    scheduleEpisodes = SERIES.map((each) => ({
      date: each.date,
      seasonNumber: 1,
      episodeNumber: 5,
      episodeTitle: null,
      seasonFinale: false,
    })),
  }: {
    listed?: string[]
    results?: MediaSearchItem[]
    search?: ReturnType<typeof vi.fn>
    series?: ReturnType<typeof vi.fn>
    romajiTitles?: ReturnType<typeof vi.fn>
    airings?: ReturnType<typeof vi.fn>
    airing?: ReturnType<typeof vi.fn>
    scheduleEpisodes?: typeof SCHEDULE_EPISODES
  } = {}) {
    const searchFn =
      search ??
      vi.fn(async (_source: unknown, title: string) =>
        results.filter((item) => {
          const found = SERIES.find((each) => each.item.id === item.id)
          return !found || title.includes(found.romaji[0]!)
        }),
      )
    const seriesFn =
      series ??
      vi.fn(async (_baseUrl: string, tmdbId: number) => {
        const found = SERIES.find((each) => each.id === tmdbId)
        return found
          ? {
              titles: found.anizip,
              airings: new Map<number, Airing>([[5, { date: found.date, sameDayBefore: 0 }]]),
            }
          : null
      })
    const romajiFn =
      romajiTitles ??
      vi.fn(async (_source: unknown, tmdbId: number) => SERIES.find((each) => each.id === tmdbId)?.romaji ?? [])
    const { deps } = fakeDeps({ listed, search: searchFn, scheduleEpisodes, airings })
    deps.mediaProvider = {
      ...deps.mediaProvider,
      romajiTitles: romajiFn as LibraryKindDeps['mediaProvider']['romajiTitles'],
    }
    deps.animeEpisodes = {
      series: seriesFn,
      airings,
      airing,
    } as unknown as LibraryKindDeps['animeEpisodes']
    return { deps, search: searchFn, series: seriesFn, romajiTitles: romajiFn, airings }
  }

  it.each([
    ['[SubsPlease] Kimetsu no Yaiba - 05 (1080p).mkv', 85937],
    ['[SubsPlease] Shingeki no Kyojin - 05 (1080p).mkv', 1429],
    ['[SubsPlease] Boku no Hero Academia - 05 (1080p).mkv', 65930],
  ])('places %s on series %i season 1 episode 5', async (path, tmdbId) => {
    const { deps } = romajiDeps()
    const placed = await scan(deps, path)

    expect(placed).toEqual({
      collection: 'tvshows',
      items: [
        { key: seriesKey(tmdbId) },
        { key: seasonKey(tmdbId, 1), indexNumber: 1 },
        { key: episodeKey(tmdbId, 1, 5), indexNumber: 5, parentIndexNumber: 1 },
      ],
    })
  })

  it('places a season-named file by its romaji title when ani.zip is unlisted, unknown or untitled', async () => {
    const scenarios = [
      romajiDeps({ listed: ['tmdb'] }),
      romajiDeps({ series: vi.fn(async () => null) }),
      romajiDeps({ series: vi.fn(async () => ({ titles: [], airings: new Map() })) }),
    ]
    for (const { deps } of scenarios) {
      const placed = await scan(deps, 'Kimetsu no Yaiba S01E05.mkv')
      expect(placed?.items.map((item) => item.key)).toEqual([
        seriesKey(85937),
        seasonKey(85937, 1),
        episodeKey(85937, 1, 5),
      ])
    }
  })

  it('leaves a romaji name with extra or missing words unidentified after reading the romaji titles', async () => {
    for (const path of [
      '[SubsPlease] Shingeki no Kyojin Zzz - 05 (1080p).mkv',
      '[SubsPlease] Kyojin - 05 (1080p).mkv',
    ]) {
      const { deps, romajiTitles } = romajiDeps({ search: vi.fn(async () => [SERIES[1]!.item]) })
      expect(await scan(deps, path)).toBeNull()
      expect(romajiTitles).toHaveBeenCalledWith(expect.anything(), 1429)
    }
  })

  it('leaves a file named by the title of a later season unidentified [spec: series/anime-season-title-unplaced]', async () => {
    const { deps, romajiTitles } = romajiDeps({
      search: vi.fn(async () => [SERIES[1]!.item]),
      romajiTitles: vi.fn(async () => ['Shingeki no Kyojin', 'Shingeki no Kyojin The Final Season']),
    })
    expect(await scan(deps, '[SubsPlease] Shingeki no Kyojin The Final Season - 05 (1080p).mkv')).toBeNull()
    expect(romajiTitles).toHaveBeenCalledWith(expect.anything(), 1429)
  })

  it('keeps placing files ani.zip or TMDB already matches without reading romaji titles, nor for other kinds', async () => {
    const frieren: MediaSearchItem = {
      id: 209867,
      kind: 'tv',
      title: '葬送的芙莉莲',
      originalTitle: '葬送のフリーレン',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '2023',
      rating: null,
      genres: ['Animation'],
    }
    const frierenTitles = ['Sousou no Frieren', '葬送のフリーレン', 'Frieren']
    const frierenAirings = new Map<number, Airing>([[7, { date: '2023-10-20', sameDayBefore: 0 }]])
    const fromAnizip = romajiDeps({
      search: vi.fn(async () => [frieren]),
      series: vi.fn(async () => ({ titles: frierenTitles, airings: frierenAirings })),
      scheduleEpisodes: [
        { date: '2023-10-20', seasonNumber: 1, episodeNumber: 7, episodeTitle: null, seasonFinale: false },
      ],
    })
    const frierenPlaced = await scan(fromAnizip.deps, '[SubsPlease] Sousou no Frieren - 07 (1080p).mkv')
    expect(frierenPlaced?.items.at(-1)?.key).toEqual(episodeKey(209867, 1, 7))
    expect(fromAnizip.romajiTitles).not.toHaveBeenCalled()

    const onePiece: MediaSearchItem = {
      id: 37854,
      kind: 'tv',
      title: 'One Piece',
      originalTitle: 'One Piece',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '1999',
      rating: null,
      genres: ['Animation'],
    }
    const fromTmdb = romajiDepsWithOnePiece(onePiece)
    const onePiecePlaced = await scan(fromTmdb.deps, '[SubsPlease] One Piece - 1100 (1080p).mkv')
    expect(onePiecePlaced?.items.at(-1)?.key).toEqual(episodeKey(37854, 22, 2))
    expect(fromTmdb.romajiTitles).not.toHaveBeenCalled()

    const drama = romajiDeps({ search: vi.fn(async () => [{ ...frieren, genres: ['Drama'] }]) })
    expect(await scan(drama.deps, 'Sousou no Frieren S01E07.mkv')).toBeNull()
    expect(drama.romajiTitles).not.toHaveBeenCalled()

    const film = romajiDeps({ search: vi.fn(async () => [{ ...frieren, kind: 'movie' }]) })
    expect(await scan(film.deps, 'Sousou no Frieren S01E07.mkv')).toBeNull()
    expect(film.romajiTitles).not.toHaveBeenCalled()
  })

  function romajiDepsWithOnePiece(onePiece: MediaSearchItem) {
    return romajiDeps({
      search: vi.fn(async () => [onePiece]),
      airings: vi.fn(async (_baseUrl: string, tmdbId: number) =>
        tmdbId === 37854 ? new Map<number, Airing>([[1100, { date: '2024-04-07', sameDayBefore: 0 }]]) : null,
      ),
      scheduleEpisodes: [
        { date: '2024-04-07', seasonNumber: 22, episodeNumber: 2, episodeTitle: null, seasonFinale: false },
      ],
    })
  }

  it('reads romaji titles once for a series across a page of files', async () => {
    const { deps, romajiTitles } = romajiDeps({
      series: vi.fn(async (_baseUrl: string, tmdbId: number) =>
        tmdbId === 85937
          ? {
              titles: SERIES[0]!.anizip,
              airings: new Map<number, Airing>([
                [5, { date: '2019-05-04', sameDayBefore: 0 }],
                [6, { date: '2019-05-11', sameDayBefore: 0 }],
              ]),
            }
          : null,
      ),
      scheduleEpisodes: [
        { date: '2019-05-04', seasonNumber: 1, episodeNumber: 5, episodeTitle: null, seasonFinale: false },
        { date: '2019-05-11', seasonNumber: 1, episodeNumber: 6, episodeTitle: null, seasonFinale: false },
      ],
    })
    const memo: ScanMemo = new Map()
    const first = await scan(deps, '[SubsPlease] Kimetsu no Yaiba - 05 (1080p).mkv', { memo })
    const second = await scan(deps, '[SubsPlease] Kimetsu no Yaiba - 06 (1080p).mkv', { memo })

    expect(first?.items.at(-1)?.key).toEqual(episodeKey(85937, 1, 5))
    expect(second?.items.at(-1)?.key).toEqual(episodeKey(85937, 1, 6))
    expect(romajiTitles.mock.calls.filter(([, id]) => id === 85937)).toHaveLength(1)
  })

  it('lets a busy or failing romaji title lookup fail the scan', async () => {
    const busy = romajiDeps({
      romajiTitles: vi.fn(async () => {
        throw new MetadataBusyError(60)
      }),
    })
    await expect(scan(busy.deps, '[SubsPlease] Kimetsu no Yaiba - 05 (1080p).mkv')).rejects.toBeInstanceOf(
      MetadataBusyError,
    )

    const down = romajiDeps({
      romajiTitles: vi.fn(async () => {
        throw new ResourceUpstreamError('TMDB is down.')
      }),
    })
    await expect(scan(down.deps, '[SubsPlease] Kimetsu no Yaiba - 05 (1080p).mkv')).rejects.toBeInstanceOf(
      ResourceUpstreamError,
    )
  })
})

describe('keeping the Bangumi Chinese name on a title card', () => {
  const animeDetails = (overrides: Partial<MediaDetails> = {}): MediaDetails =>
    ({
      id: 209867,
      kind: 'tv',
      title: 'Sousou no Frieren',
      originalTitle: '葬送のフリーレン',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '2023',
      rating: null,
      genres: ['Animation'],
      language: 'JA',
      logoUrl: null,
      status: 'Ended',
      ids: { tmdb: '209867', imdb: null, tvdb: null },
      ...overrides,
    }) as MediaDetails

  function refreshDeps({
    details = animeDetails(),
    bangumiOn = true,
    bangumiSearch = vi.fn(async () => ({
      id: 400602,
      name: '葬送のフリーレン',
      nameCn: '葬送的芙莉莲',
      score: 9,
      imageUrl: null,
    })),
  }: {
    details?: MediaDetails
    bangumiOn?: boolean
    bangumiSearch?: ReturnType<typeof vi.fn>
  } = {}) {
    const listAddons = vi.fn(async () =>
      bangumiOn ? [{ id: 'bangumi' as const, enabled: true, apiKey: null, updatedAt: null }] : [],
    )
    const refreshCard = vi.fn(async (_key: unknown, _card: { details?: { chineseTitle?: string } }) => true)
    const deps = {
      siteSettings: createMemorySiteSettings(),
      userSettings: createMemoryUserSettings(),
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: {
        baseUrl: (provider: string) => `https://airmeta.test/api/mirrors/${provider}`,
        providers: async () => ['tmdb'],
      },
      metadataSettingsRepo: { listAddons },
      metadataAddons: { bangumiSearch },
      mediaProvider: {
        details: vi.fn(async () => details),
        schedule: vi.fn(async () => ({ releases: [], episodes: [], externalIds: null })),
      },
      libraryCatalog: { refreshCard },
    } as unknown as LibraryKindDeps
    return { deps, refreshCard, bangumiSearch, listAddons }
  }

  const item = { itemId: 'series', key: seriesKey(209867), mediaKey: 'tmdb:tv:209867', refreshedAt: null }

  it('stores chineseTitle when refreshing an anime with Bangumi on', async () => {
    const { deps, refreshCard, bangumiSearch } = refreshDeps()
    await video.library.refresh(deps, item)
    expect(bangumiSearch).toHaveBeenCalledWith(
      { baseUrl: 'https://api.bgm.tv', viaAirMeta: false },
      '葬送のフリーレン',
      '2023',
    )
    expect(refreshCard).toHaveBeenCalledWith(
      seriesKey(209867),
      expect.objectContaining({
        details: expect.objectContaining({ chineseTitle: '葬送的芙莉莲' }),
      }),
    )
  })

  it('clears an earlier Chinese name when Bangumi answers another title, nothing, or another year', async () => {
    const other = refreshDeps({
      bangumiSearch: vi.fn(async () => ({
        id: 473,
        name: 'ドラえもん のび太の恐竜2006',
        nameCn: '哆啦A梦：大雄的恐龙2006',
        score: 7.4,
        imageUrl: null,
        releaseYear: 2006,
      })),
    })
    await video.library.refresh(other.deps, item)
    expect(other.refreshCard.mock.calls[0]?.[1]?.details).toHaveProperty('chineseTitle', null)

    const none = refreshDeps({ bangumiSearch: vi.fn(async () => null) })
    await video.library.refresh(none.deps, item)
    expect(none.refreshCard.mock.calls[0]?.[1]?.details).toHaveProperty('chineseTitle', null)

    const offYear = refreshDeps({
      bangumiSearch: vi.fn(async () => ({
        id: 400602,
        name: '葬送のフリーレン',
        nameCn: '葬送的芙莉莲',
        score: 9,
        imageUrl: null,
        releaseYear: 2020,
      })),
    })
    await video.library.refresh(offYear.deps, item)
    expect(offYear.refreshCard.mock.calls[0]?.[1]?.details).toHaveProperty('chineseTitle', null)
  })

  it('reads no Bangumi and stores no name when Bangumi is off or the title is not an anime', async () => {
    const off = refreshDeps({ bangumiOn: false })
    await video.library.refresh(off.deps, item)
    expect(off.bangumiSearch).not.toHaveBeenCalled()
    expect(off.refreshCard.mock.calls[0]?.[1]?.details).not.toHaveProperty('chineseTitle')

    const drama = refreshDeps({ details: animeDetails({ genres: ['Drama'] }) })
    await video.library.refresh(drama.deps, item)
    expect(drama.bangumiSearch).not.toHaveBeenCalled()
    expect(drama.listAddons).not.toHaveBeenCalled()
    expect(drama.refreshCard.mock.calls[0]?.[1]?.details).not.toHaveProperty('chineseTitle')
  })

  it('still refreshes the card and leaves an earlier name alone when Bangumi throws or answers no Chinese name', async () => {
    const failed = refreshDeps({
      bangumiSearch: vi.fn(async () => {
        throw new Error('down')
      }),
    })
    await video.library.refresh(failed.deps, item)
    expect(failed.refreshCard).toHaveBeenCalledOnce()
    expect(failed.refreshCard.mock.calls[0]?.[1]?.details).not.toHaveProperty('chineseTitle')

    const unnamed = refreshDeps({
      bangumiSearch: vi.fn(async () => ({
        id: 400602,
        name: '葬送のフリーレン',
        nameCn: null,
        score: 9,
        imageUrl: null,
      })),
    })
    await video.library.refresh(unnamed.deps, item)
    expect(unnamed.refreshCard).toHaveBeenCalledOnce()
    expect(unnamed.refreshCard.mock.calls[0]?.[1]?.details).not.toHaveProperty('chineseTitle')
  })
})
