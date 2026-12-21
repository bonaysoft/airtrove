import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { MetadataBusyError } from '@server/kernel/errors'
import { videoSearchPlan } from '@server/modules/acquisition/usecases/video-release-search'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { type CatalogKey, episodeKey, movieKey, PROVIDERS, seriesKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { describeNewSeries } from '@server/modules/library/usecases/kinds/video'
import { createMemorySiteSettings } from '@server/modules/platform'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from '../deps'
import { requestedItem } from './index'

vi.mock('@server/modules/acquisition/usecases/video-release-search', () => ({ videoSearchPlan: vi.fn() }))

const video = testMediaKinds.video

function archived(overrides: Partial<ArchivedFile>): ArchivedFile {
  return {
    downloadId: 'download-1',
    mediaKey: 'tmdb:movie:550',
    releaseTitle: 'Fight.Club.1999.2160p.UHD.BluRay.REMUX',
    infoHash: 'abc',
    storageId: 'storage-1',
    objectKey: 'library/Movies/Fight Club (1999)/Fight Club.mkv',
    fileName: 'Fight Club.mkv',
    contentType: 'video/x-matroska',
    sizeBytes: 10,
    fileIdx: null,
    ...overrides,
  }
}

function fakeDeps(listed: string[] = ['tmdb']) {
  const schedule = vi.fn(async () => ({
    title: 'One Piece',
    posterUrl: null,
    animation: true,
    releases: [],
    externalIds: null,
    episodes: [
      { date: '2024-03-31', seasonNumber: 21, episodeNumber: 99, episodeTitle: null, seasonFinale: false },
      { date: '2024-04-07', seasonNumber: 22, episodeNumber: 2, episodeTitle: null, seasonFinale: false },
      { date: '2024-04-07', seasonNumber: 22, episodeNumber: 1, episodeTitle: null, seasonFinale: false },
    ],
  }))
  const airing = vi.fn(async (_baseUrl: string, _tmdbId: number, absolute: number) =>
    absolute === 1100 ? { date: '2024-04-07', sameDayBefore: 1 } : null,
  )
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
    mediaProvider: { schedule },
    animeEpisodes: { airing },
  } as unknown as Deps
  return { deps, schedule, airing, siteSettings }
}

const season = (tmdbId: number, seasonNumber: number): CatalogKey => ({
  type: 'Season',
  series: { provider: PROVIDERS.tmdbTv, externalId: String(tmdbId) },
  seasonNumber,
})

describe('video kind', () => {
  it('files a film under its title, with the quality its release names', async () => {
    const { deps } = fakeDeps()
    expect(await video.library.locate(deps, { from: 'download', file: archived({}) })).toEqual({
      collection: 'movies',
      items: [{ key: movieKey(550) }],
      mediaInfo: { quality: { resolution: '2160p', source: 'remux' } },
    })
    expect(
      await video.library.locate(deps, {
        from: 'download',
        file: archived({ fileName: 'cover.jpg', contentType: 'image/jpeg' }),
      }),
    ).toBeNull()
  })

  it('places an anime episode numbered from the start of the series at the TMDB episode that aired that day [spec: library/anime-absolute-number]', async () => {
    const { deps, schedule, airing } = fakeDeps(['tmdb', 'anizip'])
    const onePiece = (fileName: string) =>
      video.library.locate(deps, {
        from: 'download',
        file: archived({ mediaKey: 'tmdb:tv:37854', releaseTitle: null, fileName, objectKey: `k/${fileName}` }),
      })
    const keys = async (fileName: string) => (await onePiece(fileName))?.items.map((item) => item.key)

    expect(await keys('[SubsPlease] One Piece - 1100 (1080p).mkv')).toEqual([
      seriesKey(37854),
      season(37854, 22),
      episodeKey(37854, 22, 2),
    ])
    expect(await keys('[SubsPlease] One Piece - 1101 (1080p).mkv')).toEqual([seriesKey(37854)])
    expect(await keys('One Piece - S22E03.mkv')).toEqual([
      seriesKey(37854),
      season(37854, 22),
      episodeKey(37854, 22, 3),
    ])
    expect(airing.mock.calls).toEqual([
      ['https://airmeta.test/api/mirrors/anizip', 37854, 1100],
      ['https://airmeta.test/api/mirrors/anizip', 37854, 1101],
    ])
    expect(schedule).toHaveBeenCalledTimes(1)
    expect(schedule.mock.calls[0]).toEqual([expect.anything(), 'tv', 37854, { from: '2024-04-07', to: '2024-04-07' }])

    const unlisted = fakeDeps(['tmdb'])
    const placed = await video.library.locate(unlisted.deps, {
      from: 'download',
      file: archived({ mediaKey: 'tmdb:tv:37854', releaseTitle: null, fileName: 'One Piece - 1102.mkv' }),
    })
    expect(placed?.items.map((item) => item.key)).toEqual([seriesKey(37854)])
    expect(unlisted.airing).not.toHaveBeenCalled()
  })

  it('notes the AirMeta cooldown when ani.zip is busy, still files the series, and notes nothing on a miss [spec: metadata/busy-pauses-background-work]', async () => {
    const { deps, schedule, airing, siteSettings } = fakeDeps(['tmdb', 'anizip'])
    const locate = (fileName: string) =>
      video.library.locate(deps, {
        from: 'download',
        file: archived({ mediaKey: 'tmdb:tv:37854', releaseTitle: null, fileName, objectKey: `k/${fileName}` }),
      })

    airing.mockRejectedValueOnce(new MetadataBusyError(60))
    const busy = await locate('[SubsPlease] One Piece - 1100 (1080p).mkv')
    expect(busy?.items.map((item) => item.key)).toEqual([seriesKey(37854)])
    expect(await siteSettings.get('metadata_busy_until')).toBeTruthy()
    expect(schedule).not.toHaveBeenCalled()

    await siteSettings.delete(['metadata_busy_until'], Date.now())
    airing.mockResolvedValueOnce(null)
    const miss = await locate('[SubsPlease] One Piece - 1101 (1080p).mkv')
    expect(miss?.items.map((item) => item.key)).toEqual([seriesKey(37854)])
    expect(await siteSettings.get('metadata_busy_until')).toBeNull()
    expect(schedule).not.toHaveBeenCalled()

    airing.mockRejectedValueOnce(new Error('down'))
    await expect(locate('[SubsPlease] One Piece - 1102 (1080p).mkv')).rejects.toThrow('down')
    expect(await siteSettings.get('metadata_busy_until')).toBeNull()
  })

  it('files a scanned file as the title its path names, with the codecs the scan read', async () => {
    const { deps } = fakeDeps()
    const guesses: Record<string, unknown> = {
      'Movies/Fight Club (1999).mkv': { title: 'Fight Club', year: 1999, seasonNumber: null, episodeNumber: null },
      'TV/Lost/S01E02.mkv': { title: 'Lost', year: null, seasonNumber: 1, episodeNumber: 2 },
      'Movies/Unknown.mkv': { title: 'Nothing Like It', year: 2001, seasonNumber: null, episodeNumber: null },
      'Movies/blank.mkv': { title: ' ', year: null, seasonNumber: null, episodeNumber: null },
    }
    const search = vi.fn(async (_source: unknown, title: string) =>
      title === 'Fight Club'
        ? [{ kind: 'movie', id: 550, title: 'Fight Club', originalTitle: 'Fight Club', releaseYear: '1999' }]
        : title === 'Lost'
          ? [{ kind: 'tv', id: 4607, title: 'Lost', originalTitle: 'Lost', releaseYear: '2004' }]
          : [{ kind: 'movie', id: 1, title: 'Else', originalTitle: 'Else', releaseYear: '1980' }],
    )
    const scanning = {
      ...deps,
      scannedFiles: { read: (_type: string, path: string) => guesses[path] ?? null },
      mediaProvider: { search },
    } as unknown as Deps
    const scan = (collectionType: 'movies' | 'tvshows', path: string, media: unknown = null) =>
      video.library.locate(scanning, { from: 'scan', collectionType, path, root: '', media: media as never })

    expect(
      await scan('movies', 'Movies/Fight Club (1999).mkv', {
        videoCodec: 'hevc',
        audioCodec: 'eac3',
        audioChannels: 6,
      }),
    ).toEqual({
      collection: 'movies',
      items: [{ key: movieKey(550) }],
      mediaInfo: { videoCodec: 'hevc', audioCodec: 'eac3', channels: 6 },
    })
    expect(
      await scan('tvshows', 'TV/Lost/S01E02.mkv', { videoCodec: null, audioCodec: null, audioChannels: null }),
    ).toMatchObject({
      collection: 'tvshows',
      items: [{ key: seriesKey(4607) }, { key: season(4607, 1) }, { key: episodeKey(4607, 1, 2) }],
      mediaInfo: undefined,
    })
    expect(await scan('movies', 'Movies/Unknown.mkv')).toBeNull()
    expect(await scan('movies', 'Movies/blank.mkv')).toBeNull()
    expect(await scan('movies', 'Movies/unread.mkv')).toBeNull()
  })

  it('names an episode TMDB does not list by its number', async () => {
    const { deps } = fakeDeps()
    const reading = {
      ...deps,
      libraryCatalog: { knows: async (key: CatalogKey) => key.type !== 'Episode' },
      mediaProvider: { season: async () => ({ episodes: [] }) },
    } as unknown as Deps
    const placed = await video.library.locate(reading, {
      from: 'match',
      path: 'x.mkv',
      match: { kind: 'tv', tmdbId: 4607, seasonNumber: 1, episodeNumber: 9 } as never,
    })
    expect(placed?.items.at(-1)).toEqual({
      key: episodeKey(4607, 1, 9),
      indexNumber: 9,
      parentIndexNumber: 1,
      card: { title: 'Episode 9' },
      fresh: false,
    })
  })

  it('searches for a film or an episode of a series, and names the items its keys hold', async () => {
    const { deps } = fakeDeps()
    const plan = {
      summary: { title: 'Lost', releaseYear: '2004', posterUrl: null },
      target: { kind: 'tv' },
      inputs: [{ query: 'Lost', searchType: 'tvsearch' }],
    }
    vi.mocked(videoSearchPlan).mockResolvedValue(plan as never)
    const request = (mediaKey: string, seasonNumber: number | null = null) => ({ mediaKey, seasonNumber })
    expect(
      await video.acquisition.searchPlan(deps, request('tmdb:tv:4607', 2), { episode: { number: 3 } } as never),
    ).toEqual({
      display: { title: 'Lost', year: '2004', imageUrl: null },
      mediaKind: 'video',
      target: plan.target,
      inputs: plan.inputs,
      unreleased: false,
    })
    expect(videoSearchPlan).toHaveBeenLastCalledWith(
      deps,
      expect.any(Function),
      { kind: 'tv', tmdbId: 4607 },
      { seasonNumber: 2, episodeNumber: 3, episodeCount: null },
    )
    vi.mocked(videoSearchPlan).mockResolvedValue({
      ...plan,
      summary: { ...plan.summary, releaseYear: '2999' },
    } as never)
    expect(await video.acquisition.searchPlan(deps, request('tmdb:movie:550'), {} as never)).toMatchObject({
      unreleased: true,
    })
    expect(videoSearchPlan).toHaveBeenLastCalledWith(deps, expect.any(Function), { kind: 'movie', tmdbId: 550 }, {})
    await expect(video.acquisition.searchPlan(deps, request('airmeta:book:ol-OL1W'), {} as never)).rejects.toThrow(
      'Not a film or series key.',
    )

    expect(video.library.itemKey('tmdb:movie:550')).toEqual(movieKey(550))
    expect(video.library.itemKey('tmdb:tv:4607')).toEqual(seriesKey(4607))
    expect(video.library.itemKey('airmeta:book:ol-OL1W')).toBeNull()
  })
})

describe('video requests', () => {
  function requestDeps() {
    const libraryCatalog = createMemoryLibraryCatalog()
    const details = vi.fn(async (_source: unknown, kind: 'movie' | 'tv', id: number) => ({
      kind,
      title: kind === 'movie' ? 'The Matrix' : 'Severance',
      releaseYear: kind === 'movie' ? '1999' : '2022',
      status: 'Returning Series',
      rating: null,
      runtime: '2h 16m',
      originalTitle: null,
      overview: '',
      genres: [],
      posterUrl: `/poster-${id}.jpg`,
      backdropUrl: null,
      ids: { imdb: kind === 'movie' ? 'tt0133093' : null },
    }))
    const season = vi.fn(async (_source: unknown, _id: number, seasonNumber: number) => ({
      seasonNumber,
      title: `Season ${seasonNumber}`,
      airDate: '2025-01-17',
      overview: '',
      posterUrl: null,
      episodes: [1, 2, 3].map((episodeNumber) => ({
        episodeNumber,
        title: `Episode ${episodeNumber}`,
        airDate: '2025-01-17',
        rating: null,
        runtime: null,
        overview: '',
        stillUrl: null,
      })),
    }))
    const { deps } = fakeDeps()
    Object.assign(deps, {
      libraryCatalog,
      mediaProvider: { details, season, titleFacts: vi.fn(async () => ({ collectionId: null })) },
    })
    return { deps, libraryCatalog, details }
  }

  it('asks for a film by its title item, and refuses a format or a season for it', async () => {
    const { deps, libraryCatalog } = requestDeps()
    const id = await video.request.describeRequested(deps, { mediaKey: 'tmdb:movie:603' })
    expect((await libraryCatalog.views([id])).get(id)).toMatchObject({
      type: 'Movie',
      mediaKey: 'tmdb:movie:603',
      title: 'The Matrix',
      year: '1999',
    })
    expect(() => video.request.requestedItem({ mediaKey: 'tmdb:movie:603', bookFormat: 'audiobook' })).toThrow(
      'Only a book takes a format.',
    )
    expect(() => video.request.requestedItem({ mediaKey: 'tmdb:movie:603', seasonNumber: 1 })).toThrow()
    expect(requestedItem(testMediaKinds.request, { mediaKey: 'spotify:track:1' })).toBeNull()
  })

  it('asks for a season with each of its episodes, so it is held once every episode is', async () => {
    const { deps, libraryCatalog } = requestDeps()
    const id = await video.request.describeRequested(deps, { mediaKey: 'tmdb:tv:95396', seasonNumber: 2 })
    expect((await libraryCatalog.views([id])).get(id)).toMatchObject({
      type: 'Season',
      mediaKey: 'tmdb:tv:95396',
      seasonNumber: 2,
      title: 'Severance',
    })
    await libraryCatalog.hold(episodeKey(95396, 2, 1))
    await libraryCatalog.hold(episodeKey(95396, 2, 2))
    expect(await libraryCatalog.holdsItems([id])).toEqual([false])
    await libraryCatalog.hold(episodeKey(95396, 2, 3))
    expect(await libraryCatalog.holdsItems([id])).toEqual([true])
  })
  it('makes a film from its details read alone when that read carried its releases', async () => {
    const { deps, libraryCatalog, details } = requestDeps()
    const releases = [{ date: '1999-03-31', release: 'theatrical' as const }]
    const schedule = vi.fn()
    Object.assign(deps.mediaProvider, {
      schedule,
      titleFacts: vi.fn(async () => ({ collectionId: null, releases })),
    })
    const id = await video.library.itemOf(deps, 'tmdb:movie:603')
    expect(details).toHaveBeenCalledTimes(1)
    expect(schedule).not.toHaveBeenCalled()
    expect((await libraryCatalog.views([id])).get(id)).toMatchObject({ title: 'The Matrix' })

    await video.library.refresh(deps, { itemId: id, key: movieKey(603) } as never)
    expect(details).toHaveBeenCalledTimes(2)
    expect(schedule).not.toHaveBeenCalled()
  })

  it('makes a series it does not know from one read of its card, and its episodes when asked [spec: follows/series-new-seasons]', async () => {
    const { deps, libraryCatalog, details } = requestDeps()
    const schedule = vi.fn(async () => ({
      title: 'Severance',
      posterUrl: null,
      animation: false,
      releases: [],
      externalIds: null,
      episodes: [{ date: '2025-01-17', seasonNumber: 2, episodeNumber: 1, episodeTitle: null, seasonFinale: false }],
    }))
    Object.assign(deps.mediaProvider, { schedule })
    const series = await describeNewSeries(deps, 95396)
    expect(details).toHaveBeenCalledTimes(1)
    expect(schedule).not.toHaveBeenCalled()
    expect(await libraryCatalog.find(seriesKey(95396))).toBe(series.itemId)
    await series.recordEpisodes()
    expect(schedule).toHaveBeenCalledTimes(1)
    expect(await libraryCatalog.find(episodeKey(95396, 2, 1))).not.toBeNull()
  })
})
