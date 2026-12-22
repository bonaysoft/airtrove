import { MetadataBusyError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import type { SourceTarget } from '@server/modules/metadata'
import type { MetadataAddonRecord } from '@server/modules/metadata/ports'
import { listMetadataAddons, updateMetadataAddon } from '@server/modules/metadata/usecases/addons'
import { inboxDeps } from '@server/modules/notifications/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { createMemoryJobQueue, createMemoryJobsRepo, createMemoryLeases } from '@server/modules/platform/testing'
import type { Deps } from '@server/modules/views/usecases/deps'
import { bookWork } from '@server/test-support/composed-books'
import { memoryItemCards } from '@server/test-support/item-cards'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { metadataPreferences } from '@server/test-support/site-settings'
import type { MediaDetails, MediaSeasonDetails, MetadataPreferences } from '@shared/types/metadata'
import { describe, expect, it, vi } from 'vitest'
import { type CatalogKey, episodeKey, movieKey, PROVIDERS, seriesKey } from '../domain/item-keys'
import type { CatalogCard, CatalogNode, DueItem } from '../ports'
import { createMemoryLibraryCatalog } from '../testing'
import {
  enrichMediaExtras,
  getMemberMetadataPreferences,
  getMetadataPreferences,
  readMetadataSample,
  refreshLibraryMetadata,
  requestMetadataRefresh,
  setMemberMetadataPreferences,
  updateMetadataPreferences,
} from './metadata'

const cloudTarget = { baseUrl: 'https://metadata.app.test/api/mirrors/tmdb', language: 'zh-CN' }

function settingsRepo(addons: MetadataAddonRecord[] = []) {
  const records = [...addons]
  return {
    listAddons: vi.fn(async () => records),
    saveAddon: vi.fn(async (id: MetadataAddonRecord['id'], input: { enabled: boolean; apiKey: string | null }) => {
      const record = { id, ...input, updatedAt: '2026-12-02T00:00:00.000Z' }
      const index = records.findIndex((item) => item.id === id)
      if (index >= 0) records[index] = record
      else records.push(record)
      return record
    }),
  }
}

function addonsProvider() {
  return {
    omdbRatings: vi.fn(async () => ({
      title: 'Dune: Part Two',
      ratings: [
        { source: 'imdb' as const, value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' },
        { source: 'rottenTomatoes' as const, value: '92%', url: null },
      ],
    })),
    fanartLogo: vi.fn(async () => 'https://assets.fanart.tv/logo.png'),
    mdblistRatings: vi.fn(async () => ({
      title: 'Dune: Part Two',
      ratings: [
        { source: 'imdb' as const, value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' },
        { source: 'letterboxd' as const, value: '4.4/5', url: null },
        { source: 'trakt' as const, value: '86%', url: null },
      ],
    })),
    bangumiSearch: vi.fn(async () => ({
      id: 400602,
      name: '葬送のフリーレン',
      nameCn: '葬送的芙莉莲',
      score: 9.04,
      imageUrl: null,
    })),
    bangumiSubject: vi.fn(async () => ({
      id: 400602,
      name: '葬送のフリーレン',
      nameCn: '葬送的芙莉莲',
      score: 9,
      imageUrl: 'https://lain.bgm.tv/x.jpg',
    })),
  }
}

const MEDIA_PROVIDERS = ['tmdb', 'musicbrainz', 'openlibrary']

function createDeps(
  addons: MetadataAddonRecord[] = [],
  preferences: Partial<MetadataPreferences> = {},
  listed: string[] = MEDIA_PROVIDERS,
) {
  const metadataSettingsRepo = settingsRepo(addons)
  const siteSettings = createMemorySiteSettings({ metadata_preferences: metadataPreferences(preferences) })
  const userSettings = createMemoryUserSettings()
  const metadataAddons = addonsProvider()
  const mediaProvider = {
    summary: vi.fn(async () => ({
      id: 693134,
      kind: 'movie',
      title: '沙丘2',
      originalTitle: 'Dune: Part Two',
      posterUrl: 'https://image.tmdb.org/p.jpg',
      releaseYear: '2024',
    })),
    details: vi.fn(
      async (_source: unknown, _kind: unknown, _id: number) =>
        ({ title: 'Title', releaseYear: null, rating: null, status: 'Ended', ids: {} }) as unknown as MediaDetails,
    ),
    titleFacts: vi.fn(async () => ({ collectionId: null })),
    season: vi.fn(
      async (_source: unknown, _id: number, _season: number) => ({ episodes: [] }) as unknown as MediaSeasonDetails,
    ),
    schedule: vi.fn(async (_source: unknown, _kind: unknown) => ({
      releases: [] as unknown[],
      episodes: [] as unknown[],
    })),
  }
  const musicProvider = {
    details: vi.fn(async () => ({
      title: 'OK Computer',
      artist: 'Radiohead',
      coverArt: { frontUrl: 'https://caa/front.jpg', frontThumbnailUrl: null },
    })),
  }
  const composedBooks = {
    read: vi.fn(async () => bookWork({ title: "Harry Potter and the Philosopher's Stone", authors: [] })),
  }
  const itemCards = {
    ...memoryItemCards(),
    listDue: vi.fn(async () => [] as DueItem[]),
    deferRefresh: vi.fn(async (_itemId: string, _refreshedAt: number) => {}),
  }
  const libraryCatalog = {
    refreshCard: vi.fn(async (_key: CatalogKey, _card: Partial<CatalogCard>) => true),
    describe: vi.fn(async (_placement: { items: CatalogNode[] }) => ['item']),
  }
  const deps = {
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: {
      baseUrl: (provider: string) => `https://metadata.app.test/api/mirrors/${provider}`,
      providers: async () => listed,
    },
    metadataSettingsRepo,
    siteSettings,
    userSettings,
    metadataAddons,
    mediaProvider,
    itemCards,
    leases: createMemoryLeases(),
    jobsRepo: createMemoryJobsRepo(),
    jobQueue: createMemoryJobQueue(),
    musicProvider,
    bookProvider: {
      details: vi.fn(async () => ({ title: "Harry Potter and the Philosopher's Stone", authors: [] })),
    },
    composedBooks,
    libraryCatalog,
    mediaKinds: testMediaKinds,
  } as never as Deps
  return {
    deps,
    metadataSettingsRepo,
    siteSettings,
    userSettings,
    metadataAddons,
    mediaProvider,
    musicProvider,
    composedBooks,
    itemCards,
    libraryCatalog,
  }
}

const details = (overrides: Partial<MediaDetails> = {}): MediaDetails =>
  ({
    id: 693134,
    kind: 'movie',
    title: 'Dune: Part Two',
    originalTitle: 'Dune: Part Two',
    genres: [],
    language: 'EN',
    logoUrl: null,
    ids: { tmdb: '693134', imdb: 'tt15239678', tvdb: null },
    ...overrides,
  }) as MediaDetails

describe('metadata add-ons', () => {
  it('lists every add-on with a masked key, and refuses to turn a keyed one on without a key', async () => {
    const { deps } = createDeps([
      { id: 'omdb', enabled: true, apiKey: 'secret-abcd', updatedAt: '2026-12-01T00:00:00.000Z' },
    ])
    const off = { servedByAirMeta: false, keyHint: null, updatedAt: null, connection: null }
    const keyed = { takesKey: true, switchable: true, available: true, requiresKey: true }
    const unserved = {
      enabled: false,
      takesKey: false,
      switchable: false,
      available: false,
      requiresKey: false,
      ...off,
    }
    await expect(listMetadataAddons(deps)).resolves.toEqual([
      { id: 'airmeta', ...unserved, enabled: true, available: true, servedByAirMeta: true, connection: 'direct' },
      {
        id: 'omdb',
        enabled: true,
        ...keyed,
        servedByAirMeta: false,
        keyHint: 'abcd',
        connection: 'direct',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { id: 'fanart', ...unserved, takesKey: true },
      { id: 'mdblist', enabled: false, ...keyed, ...off },
      {
        id: 'bangumi',
        enabled: false,
        takesKey: false,
        switchable: true,
        available: true,
        requiresKey: false,
        ...off,
        connection: 'direct',
      },
      { id: 'tvmaze', ...unserved },
      { id: 'anizip', ...unserved },
    ])
    await expect(updateMetadataAddon(deps, 'airmeta', { enabled: false })).rejects.toThrow(
      'AirMeta has no settings and is always on when available.',
    )
    await expect(updateMetadataAddon(deps, 'fanart', { enabled: true })).rejects.toThrow(
      'AirMeta does not serve fanart.tv and no instance key is set.',
    )
    await expect(updateMetadataAddon(deps, 'fanart', { apiKey: ' key-1234 ', enabled: true })).resolves.toMatchObject({
      enabled: true,
      keyHint: '1234',
    })
    await expect(updateMetadataAddon(deps, 'bangumi', { enabled: true })).resolves.toMatchObject({ enabled: true })
    await expect(updateMetadataAddon(deps, 'omdb', { apiKey: '', enabled: false })).resolves.toMatchObject({
      enabled: false,
      keyHint: null,
    })
  })

  it('turns on the add-ons AirMeta serves until the administrator turns one off [spec: metadata/keyed-source-on-with-key]', async () => {
    const { deps } = createDeps([], {}, [...MEDIA_PROVIDERS, 'omdb', 'fanart', 'mdblist'])
    expect(
      (await listMetadataAddons(deps)).map(({ id, enabled, requiresKey, servedByAirMeta }) => ({
        id,
        enabled,
        requiresKey,
        servedByAirMeta,
      })),
    ).toEqual([
      { id: 'airmeta', enabled: true, requiresKey: false, servedByAirMeta: true },
      { id: 'omdb', enabled: true, requiresKey: false, servedByAirMeta: true },
      { id: 'fanart', enabled: true, requiresKey: false, servedByAirMeta: true },
      { id: 'mdblist', enabled: true, requiresKey: false, servedByAirMeta: true },
      { id: 'bangumi', enabled: false, requiresKey: false, servedByAirMeta: false },
      { id: 'tvmaze', enabled: false, requiresKey: false, servedByAirMeta: false },
      { id: 'anizip', enabled: false, requiresKey: false, servedByAirMeta: false },
    ])
    await updateMetadataAddon(deps, 'omdb', { enabled: false })
    expect((await listMetadataAddons(deps)).find((addon) => addon.id === 'omdb')?.enabled).toBe(false)

    const { deps: withoutOmdb } = createDeps([], {}, [...MEDIA_PROVIDERS, 'fanart', 'mdblist'])
    expect((await listMetadataAddons(withoutOmdb)).find((addon) => addon.id === 'omdb')).toMatchObject({
      enabled: false,
      requiresKey: true,
    })
    await expect(updateMetadataAddon(withoutOmdb, 'omdb', { enabled: true })).rejects.toThrow(
      'OMDb needs an API key before it can be turned on.',
    )
  })

  it('shows fanart.tv as always on and switches between AirMeta and the saved key [spec: metadata/keyed-source-on-with-key]', async () => {
    const { deps, metadataAddons } = createDeps([{ id: 'fanart', enabled: false, apiKey: null, updatedAt: null }], {}, [
      ...MEDIA_PROVIDERS,
      'fanart',
    ])
    expect((await listMetadataAddons(deps)).find(({ id }) => id === 'fanart')).toMatchObject({
      enabled: true,
      switchable: false,
      takesKey: true,
      available: true,
      servedByAirMeta: true,
      keyHint: null,
    })
    await expect(readMetadataSample(deps, 'fanart')).resolves.toMatchObject({ ok: true })
    expect(metadataAddons.fanartLogo).toHaveBeenLastCalledWith(
      {
        baseUrl: 'https://metadata.app.test/api/mirrors/fanart',
        apiKey: null,
      },
      { kind: 'movie', tmdbId: 693134 },
      'en',
    )
    await expect(updateMetadataAddon(deps, 'fanart', { apiKey: 'own-key' })).resolves.toMatchObject({
      enabled: true,
      keyHint: '-key',
    })
    await expect(readMetadataSample(deps, 'fanart')).resolves.toMatchObject({ ok: true })
    expect(metadataAddons.fanartLogo).toHaveBeenLastCalledWith(
      {
        baseUrl: 'https://webservice.fanart.tv/v3',
        apiKey: 'own-key',
      },
      { kind: 'movie', tmdbId: 693134 },
      'en',
    )
    await expect(updateMetadataAddon(deps, 'fanart', { apiKey: '' })).resolves.toMatchObject({
      enabled: true,
      keyHint: null,
    })
  })

  it('reads AirMeta without a key, and the provider itself once the administrator saves their own', async () => {
    const listed = [...MEDIA_PROVIDERS, 'omdb', 'fanart', 'mdblist']
    const { deps, metadataAddons } = createDeps([], {}, listed)
    await enrichMediaExtras(deps, details(), null, cloudTarget)
    expect(metadataAddons.omdbRatings).toHaveBeenCalledWith(
      { baseUrl: 'https://metadata.app.test/api/mirrors/omdb', apiKey: null },
      'tt15239678',
    )
    expect(metadataAddons.mdblistRatings).toHaveBeenCalledWith(
      { baseUrl: 'https://metadata.app.test/api/mirrors/mdblist', apiKey: null },
      'movie',
      'tt15239678',
    )
    expect(metadataAddons.fanartLogo).toHaveBeenCalledWith(
      { baseUrl: 'https://metadata.app.test/api/mirrors/fanart', apiKey: null },
      { kind: 'movie', tmdbId: 693134 },
      'zh',
    )

    await updateMetadataAddon(deps, 'omdb', { apiKey: 'own-omdb-key' })
    await updateMetadataAddon(deps, 'mdblist', { apiKey: 'own-mdblist-key' })
    await updateMetadataAddon(deps, 'fanart', { apiKey: 'own-fanart-key' })
    await enrichMediaExtras(deps, details(), null, cloudTarget)
    expect(metadataAddons.omdbRatings).toHaveBeenLastCalledWith(
      { baseUrl: 'https://www.omdbapi.com', apiKey: 'own-omdb-key' },
      'tt15239678',
    )
    expect(metadataAddons.mdblistRatings).toHaveBeenLastCalledWith(
      { baseUrl: 'https://api.mdblist.com', apiKey: 'own-mdblist-key' },
      'movie',
      'tt15239678',
    )
    expect(metadataAddons.fanartLogo).toHaveBeenLastCalledWith(
      { baseUrl: 'https://webservice.fanart.tv/v3', apiKey: 'own-fanart-key' },
      { kind: 'movie', tmdbId: 693134 },
      'zh',
    )
  })
})

describe('metadata preferences', () => {
  it('reads and saves the preferences', async () => {
    const { deps } = createDeps()
    await expect(updateMetadataPreferences(deps, { language: 'en-US' })).resolves.toMatchObject({ language: 'en-US' })
    await expect(getMetadataPreferences(deps)).resolves.toMatchObject({ language: 'en-US', refreshInterval: 'weekly' })
  })

  it('refreshes library cards older than the interval and records a full pass', async () => {
    const { deps, itemCards, siteSettings } = createDeps([], { refreshInterval: 'daily' })
    const now = new Date('2026-12-02T12:00:00.000Z')
    await expect(refreshLibraryMetadata(deps, 'secret', now)).resolves.toEqual({ refreshed: 0, failed: 0 })
    expect(itemCards.listDue).toHaveBeenCalledWith(
      { before: Date.parse('2026-12-01T12:00:00.000Z'), dailyBefore: Date.parse('2026-12-01T12:00:00.000Z') },
      40,
    )
    expect(await siteSettings.get('metadata_preferences')).toMatchObject({
      refreshInterval: 'daily',
      lastRefreshedAt: '2026-12-02T12:00:00.000Z',
    })
  })

  it('tells the administrators once when the refresh they asked for is done [spec: notifications/metadata-refresh-finished]', async () => {
    const { deps } = createDeps([], {
      refreshInterval: 'daily',
      refreshRequestedAt: '2026-12-02T11:00:00.000Z',
      lastRefreshedAt: '2026-11-30T12:00:00.000Z',
    })
    const inbox = inboxDeps([
      { id: 'admin-1', role: 'admin' },
      { id: 'member', role: 'user' },
    ])
    const told = { ...deps, ...inbox } as never as Deps
    await refreshLibraryMetadata(told, 'secret', new Date('2026-12-02T12:00:00.000Z'))
    await refreshLibraryMetadata(told, 'secret', new Date('2026-12-02T13:00:00.000Z'))
    expect(inbox.inboxRepo.rows.map((row) => [row.userId, row.event, row.link])).toEqual([
      ['admin-1', 'metadata-refresh-finished', '/admin/media-sources'],
    ])
  })

  it('refreshes airing series daily and everything else at the chosen interval [spec: metadata/refresh-airing-daily]', async () => {
    const { deps, itemCards } = createDeps([], { refreshInterval: 'monthly' })
    const now = new Date('2026-12-02T12:00:00.000Z')
    await refreshLibraryMetadata(deps, 'secret', now)
    expect(itemCards.listDue).toHaveBeenCalledWith(
      { before: Date.parse('2026-11-02T12:00:00.000Z'), dailyBefore: Date.parse('2026-12-01T12:00:00.000Z') },
      40,
    )
  })

  it('reads a series with the air dates of its coming episodes, and a held episode from its season', async () => {
    const { deps, itemCards, libraryCatalog, mediaProvider } = createDeps()
    const due = (key: CatalogKey, mediaKey: string): DueItem => ({ itemId: mediaKey, key, mediaKey, refreshedAt: null })
    itemCards.listDue.mockResolvedValueOnce([
      due(seriesKey(1), 'tmdb:tv:1'),
      due(episodeKey(2, 1, 3), 'tmdb:tv:2'),
      due(movieKey(5), 'tmdb:movie:5'),
    ])
    mediaProvider.details.mockImplementation(
      async (_source: unknown, kind: unknown) =>
        ({
          kind,
          title: kind === 'tv' ? 'Series' : 'Film',
          releaseYear: '2026',
          rating: null,
          status: 'Returning Series',
          releaseInfo: kind === 'movie' ? { releaseDate: '2026-12-18', certification: null } : null,
          ids: {},
        }) as unknown as MediaDetails,
    )
    const releases = [
      { date: '2026-12-18', release: 'theatrical' },
      { date: '2027-02-02', release: 'digital' },
    ]
    mediaProvider.schedule.mockImplementation(async (_source: unknown, kind: unknown) =>
      kind === 'movie'
        ? { releases, episodes: [] }
        : {
            releases: [],
            episodes: [
              { date: '2026-12-08', seasonNumber: 2, episodeNumber: 1, episodeTitle: 'Return', seasonFinale: false },
              { date: '2026-12-15', seasonNumber: 2, episodeNumber: 2, episodeTitle: null, seasonFinale: true },
            ],
          },
    )
    libraryCatalog.refreshCard.mockImplementation(
      async (key: CatalogKey) => !(key.type === 'Episode' && key.episodeNumber === 2),
    )
    mediaProvider.season.mockResolvedValueOnce({
      episodes: [{ episodeNumber: 3, title: 'Held', airDate: '2026-01-01', rating: null, runtime: null, overview: '' }],
    } as unknown as MediaSeasonDetails)

    await expect(refreshLibraryMetadata(deps, 'secret', new Date('2026-12-02T12:00:00.000Z'))).resolves.toEqual({
      refreshed: 3,
      failed: 0,
    })
    expect(mediaProvider.schedule).toHaveBeenCalledTimes(2)
    expect(mediaProvider.season).toHaveBeenCalledWith(expect.anything(), 2, 1)
    const cards = libraryCatalog.refreshCard.mock.calls
    expect(cards).toContainEqual([seriesKey(1), expect.objectContaining({ status: 'Continuing' })])
    expect(cards).toContainEqual([
      movieKey(5),
      expect.objectContaining({ premiereDate: '2026-12-18', details: expect.objectContaining({ releases }) }),
    ])
    expect(cards).toContainEqual([
      episodeKey(1, 2, 1),
      { title: 'Return', premiereDate: '2026-12-08', details: { seasonFinale: false } },
    ])
    expect(cards).toContainEqual([episodeKey(2, 1, 3), expect.objectContaining({ title: 'Held' })])
    const [[placement]] = libraryCatalog.describe.mock.calls
    expect(placement.items.at(-1)).toMatchObject({
      key: episodeKey(1, 2, 2),
      card: { title: 'Episode 2', premiereDate: '2026-12-15', details: { seasonFinale: true } },
    })
  })

  it('backfills IMDb ids on movie and series card refreshes without duplicating existing ids', async () => {
    const { deps, itemCards, mediaProvider } = createDeps()
    const memoryCatalog = createMemoryLibraryCatalog()
    const movieId = await memoryCatalog.put(movieKey(550), { title: 'Fight Club' })
    const seriesId = await memoryCatalog.put(seriesKey(1399), { title: 'Game of Thrones' })
    const due: DueItem[] = [
      { itemId: movieId, key: movieKey(550), mediaKey: 'tmdb:movie:550', refreshedAt: null },
      { itemId: seriesId, key: seriesKey(1399), mediaKey: 'tmdb:tv:1399', refreshedAt: null },
    ]
    itemCards.listDue.mockResolvedValue(due)
    mediaProvider.details.mockImplementation(async (_source, kind) =>
      kind === 'movie'
        ? ({
            kind: 'movie',
            title: 'Fight Club',
            releaseYear: '1999',
            rating: 8.4,
            ids: { imdb: 'tt0137523' },
          } as unknown as MediaDetails)
        : ({
            kind: 'tv',
            title: 'Game of Thrones',
            status: 'Ended',
            releaseYear: '2011',
            rating: 8.5,
            ids: { imdb: 'tt0944947' },
          } as unknown as MediaDetails),
    )

    const refreshDeps = { ...deps, libraryCatalog: memoryCatalog } as never as Deps
    await expect(refreshLibraryMetadata(refreshDeps, 'secret')).resolves.toEqual({ refreshed: 2, failed: 0 })
    expect(memoryCatalog.items.get(movieId)?.card).toMatchObject({ title: 'Fight Club', year: 1999 })
    expect(memoryCatalog.items.get(movieId)?.ids).toEqual([
      { provider: PROVIDERS.tmdbMovie, externalId: '550' },
      { provider: PROVIDERS.imdb, externalId: 'tt0137523' },
    ])
    expect(memoryCatalog.items.get(seriesId)?.ids).toEqual([
      { provider: PROVIDERS.tmdbTv, externalId: '1399' },
      { provider: PROVIDERS.imdb, externalId: 'tt0944947' },
    ])

    await expect(refreshLibraryMetadata(refreshDeps, 'secret')).resolves.toEqual({ refreshed: 2, failed: 0 })
    expect(memoryCatalog.items.get(movieId)?.ids).toHaveLength(2)
    expect(memoryCatalog.items.get(seriesId)?.ids).toHaveLength(2)

    await expect(memoryCatalog.refreshCard(movieKey(550), { title: 'Fight Club (Updated)' })).resolves.toBe(true)
    expect(memoryCatalog.items.get(movieId)?.card.title).toBe('Fight Club (Updated)')
    expect(memoryCatalog.items.get(movieId)?.ids).toHaveLength(2)
  })

  it('keeps the time each coming episode airs, read once from TVmaze for the series [spec: calendar/air-time]', async () => {
    const { deps, itemCards, libraryCatalog, mediaProvider } = createDeps([], {}, ['tmdb', 'tvmaze'])
    itemCards.listDue.mockResolvedValueOnce([
      { itemId: 'series', key: seriesKey(1), mediaKey: 'tmdb:tv:1', refreshedAt: null },
    ])
    mediaProvider.details.mockResolvedValueOnce({
      kind: 'tv',
      title: 'Series',
      status: 'Returning Series',
      rating: null,
      ids: {},
    } as unknown as MediaDetails)
    mediaProvider.schedule.mockResolvedValueOnce({
      externalIds: { tvdb: 121361, imdb: null },
      episodes: [
        { date: '2099-12-08', seasonNumber: 1, episodeNumber: 1, episodeTitle: 'Pilot', seasonFinale: false },
        { date: '2099-12-15', seasonNumber: 1, episodeNumber: 2, episodeTitle: 'Two', seasonFinale: false },
      ],
    } as never)
    const airTimes = vi.fn(async () => new Map([['s1e1', '2099-12-08T01:00:00.000Z']]))
    await refreshLibraryMetadata({ ...deps, airTimes: { airTimes } } as never as Deps, 'secret')
    expect(airTimes).toHaveBeenCalledOnce()
    expect(airTimes).toHaveBeenCalledWith('https://metadata.app.test/api/mirrors/tvmaze', { tvdb: 121361, imdb: null })
    expect(libraryCatalog.refreshCard).toHaveBeenCalledWith(episodeKey(1, 1, 1), {
      title: 'Pilot',
      premiereDate: '2099-12-08',
      details: { seasonFinale: false, airTime: '2099-12-08T01:00:00.000Z' },
    })
    expect(libraryCatalog.refreshCard).toHaveBeenCalledWith(episodeKey(1, 1, 2), {
      title: 'Two',
      premiereDate: '2099-12-15',
      details: { seasonFinale: false },
    })
  })

  it('puts off items that fail to refresh, and leaves the full pass unrecorded [spec: calendar/unavailable-title]', async () => {
    const { deps, itemCards, mediaProvider, siteSettings } = createDeps()
    const now = new Date('2026-12-02T12:00:00.000Z')
    itemCards.listDue.mockResolvedValueOnce([
      { itemId: 'series', key: seriesKey(3), mediaKey: 'tmdb:tv:3', refreshedAt: 0 },
      { itemId: 'film', key: movieKey(1), mediaKey: 'tmdb:movie:1', refreshedAt: 0 },
    ])
    mediaProvider.details.mockRejectedValue(new Error('TMDB down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(refreshLibraryMetadata(deps, 'secret', now)).resolves.toEqual({ refreshed: 0, failed: 2 })
    expect((await siteSettings.get('metadata_preferences'))?.lastRefreshedAt).toBeNull()
    const day = 86_400_000
    expect(itemCards.deferRefresh).toHaveBeenCalledWith('series', now.getTime() - day + 3_600_000)
    expect(itemCards.deferRefresh).toHaveBeenCalledWith('film', now.getTime() - 7 * day + 3_600_000)
    warn.mockRestore()
  })

  it('reads nothing while AirMeta cools down, and stops a pass at a busy answer', async () => {
    const { deps, itemCards, mediaProvider, siteSettings } = createDeps()
    itemCards.listDue.mockResolvedValue([
      { itemId: 'a', key: movieKey(1), mediaKey: 'tmdb:movie:1', refreshedAt: 0 },
      { itemId: 'b', key: movieKey(2), mediaKey: 'tmdb:movie:2', refreshedAt: 0 },
    ])
    mediaProvider.details.mockRejectedValueOnce(new MetadataBusyError(120))
    await expect(refreshLibraryMetadata(deps, 'secret')).resolves.toEqual({ refreshed: 0, failed: 0 })
    expect(mediaProvider.details).toHaveBeenCalledOnce()
    expect(itemCards.deferRefresh).not.toHaveBeenCalled()
    expect(await siteSettings.get('metadata_busy_until')).toBeTruthy()
    itemCards.listDue.mockClear()
    await refreshLibraryMetadata(deps, 'secret')
    expect(itemCards.listDue).not.toHaveBeenCalled()
  })

  it('runs one pass at a time [spec: calendar/unavailable-title]', async () => {
    const { deps, itemCards } = createDeps()
    const leases = (deps as unknown as { leases: ReturnType<typeof createMemoryLeases> }).leases
    await leases.acquire('item-cards:refresh', 'another-pass', Date.now(), Date.now() + 60_000)
    await refreshLibraryMetadata(deps, 'secret')
    expect(itemCards.listDue).not.toHaveBeenCalled()
  })

  it('asks for a refresh of everything older than now, as a run of the refresh task', async () => {
    const { deps, itemCards } = createDeps()
    const now = Date.parse('2026-12-01T00:00:00Z')
    const result = await requestMetadataRefresh(deps, now)
    expect(result).toMatchObject({ kind: 'accepted', run: { status: 'queued', trigger: 'manual', queuedAt: now } })
    expect((await getMetadataPreferences(deps)).refreshRequestedAt).toBe(new Date(now).toISOString())
    await refreshLibraryMetadata(deps, 'secret', new Date(now + 1))
    expect(itemCards.listDue).toHaveBeenCalledWith({ before: now, dailyBefore: now }, 40)
  })

  it("keeps each member's own display language, and clears it back to the instance's", async () => {
    const { deps, userSettings } = createDeps()
    await expect(getMemberMetadataPreferences(deps, 'u1')).resolves.toEqual({ language: null })
    await expect(setMemberMetadataPreferences(deps, 'u1', { language: 'original' })).resolves.toEqual({
      language: 'original',
    })
    await expect(getMemberMetadataPreferences(deps, 'u1')).resolves.toEqual({ language: 'original' })
    await expect(getMemberMetadataPreferences(deps, 'u2')).resolves.toEqual({ language: null })
    await setMemberMetadataPreferences(deps, 'u1', { language: null })
    expect((await userSettings.list('metadata_language')).has('u1')).toBe(false)
    await expect(getMemberMetadataPreferences(deps, 'u1')).resolves.toEqual({ language: null })
  })
})

describe('readMetadataSample', () => {
  it('reads each provider through its current settings', async () => {
    const { deps } = createDeps([
      { id: 'mdblist', enabled: true, apiKey: 'mdblist-key', updatedAt: null },
      { id: 'omdb', enabled: false, apiKey: 'omdb-key', updatedAt: null },
      { id: 'fanart', enabled: true, apiKey: 'fanart-key', updatedAt: null },
    ])
    await expect(readMetadataSample(deps, 'tmdb')).resolves.toMatchObject({
      ok: true,
      title: '沙丘2',
      connection: 'proxy',
      language: 'en-US',
      imageShape: 'poster',
    })
    await expect(readMetadataSample(deps, 'omdb')).resolves.toMatchObject({ ok: true, subtitle: '8.5/10 · 92%' })
    await expect(readMetadataSample(deps, 'mdblist')).resolves.toMatchObject({
      ok: true,
      subtitle: '8.5/10 · 4.4/5 · 86%',
      connection: null,
    })
    await expect(readMetadataSample(deps, 'fanart')).resolves.toMatchObject({ ok: true, imageShape: 'logo' })
    await expect(readMetadataSample(deps, 'bangumi')).resolves.toMatchObject({
      ok: true,
      title: '葬送的芙莉莲',
      subtitle: '9',
    })
  })

  it('says why a read failed', async () => {
    const { deps, metadataAddons } = createDeps()
    await expect(readMetadataSample(deps, 'omdb')).resolves.toMatchObject({
      ok: false,
      message: 'OMDb API key is missing.',
    })
    const withKey = createDeps([{ id: 'fanart', enabled: true, apiKey: 'k', updatedAt: null }])
    withKey.metadataAddons.fanartLogo.mockResolvedValueOnce(null as never)
    await expect(readMetadataSample(withKey.deps, 'fanart')).resolves.toMatchObject({
      ok: false,
      message: 'fanart.tv has no logo for the sample title.',
    })
    metadataAddons.bangumiSubject.mockRejectedValueOnce('boom')
    await expect(readMetadataSample(deps, 'bangumi')).resolves.toMatchObject({ ok: false, message: 'The read failed.' })
  })

  it('propagates a busy chart sample to the shared HTTP error handler', async () => {
    const { deps } = createDeps([], {}, ['musicbrainz'])
    const busy = new MetadataBusyError(35)
    const chartDeps = { ...deps, musicCharts: { chart: vi.fn().mockRejectedValue(busy), newReleases: vi.fn() } }
    await expect(readMetadataSample(chartDeps, 'airmeta')).rejects.toBe(busy)
  })

  it('reads a sample from each keyless outside source, and says when AirMeta does not serve one', async () => {
    const { deps: base } = createDeps([], {}, [...MEDIA_PROVIDERS, 'tvmaze', 'anizip'])
    const chart = vi.fn(async (_input: unknown) => ({
      results: [{ title: 'Ruby', artist: 'Jennie', thumbnailUrl: 'https://caa/ruby.jpg' }],
    }))
    const deps = {
      ...(base as never as Record<string, unknown>),
      musicCharts: { chart },
      airTimes: { airTimes: async () => new Map([['1:1', '2022-02-18T07:00:00Z']]) },
      animeEpisodes: { airing: async () => ({ date: '2023-09-29' }) },
      mediaKinds: testMediaKinds,
    } as never as Deps
    await expect(readMetadataSample(deps, 'airmeta')).resolves.toMatchObject({
      ok: true,
      title: 'Ruby',
      imageUrl: 'https://caa/ruby.jpg',
    })
    expect(chart).toHaveBeenCalledExactlyOnceWith({ page: 1, pageSize: 1, kind: 'albums', genreId: 0 })
    chart.mockResolvedValueOnce({ results: [] })
    await expect(readMetadataSample(deps, 'airmeta')).resolves.toMatchObject({
      ok: false,
      message: 'The chart has no entries.',
    })
    await expect(readMetadataSample(deps, 'tvmaze')).resolves.toMatchObject({ ok: true, subtitle: '2022-02-18' })
    await expect(readMetadataSample(deps, 'anizip')).resolves.toMatchObject({ ok: true, subtitle: '2023-09-29' })
    const { deps: unserved } = createDeps()
    await expect(readMetadataSample(unserved, 'airmeta')).resolves.toMatchObject({
      ok: false,
      message: 'The deezer chart is unavailable.',
    })
    await expect(readMetadataSample(unserved, 'tvmaze')).resolves.toMatchObject({
      ok: false,
      message: 'AirMeta does not serve TVmaze now.',
    })
  })

  it('shows the original title when the display language is each title’s own', async () => {
    const { deps } = createDeps([], { language: 'original' })
    await expect(readMetadataSample(deps, 'tmdb')).resolves.toMatchObject({
      title: 'Dune: Part Two',
      language: 'original',
    })
  })
})

describe('enrichMediaExtras', () => {
  it('returns empty extras when no add-on is on', async () => {
    const { deps, metadataAddons } = createDeps()
    await expect(enrichMediaExtras(deps, details(), null, cloudTarget)).resolves.toEqual({
      externalRatings: [],
      logoUrl: null,
      title: null,
    })
    expect(metadataAddons.omdbRatings).not.toHaveBeenCalled()
  })

  it('adds OMDb scores and a fanart.tv logo in the display language', async () => {
    const { deps, metadataAddons } = createDeps([
      { id: 'omdb', enabled: true, apiKey: 'omdb-key', updatedAt: null },
      { id: 'fanart', enabled: true, apiKey: 'fanart-key', updatedAt: null },
    ])
    const fanartTarget = { baseUrl: 'https://webservice.fanart.tv/v3', apiKey: 'fanart-key' }
    const enriched = await enrichMediaExtras(deps, details(), null, cloudTarget)
    expect(enriched.externalRatings).toHaveLength(2)
    expect(enriched.logoUrl).toBe('https://assets.fanart.tv/logo.png')
    expect(metadataAddons.fanartLogo).toHaveBeenCalledWith(fanartTarget, { kind: 'movie', tmdbId: 693134 }, 'zh')

    await enrichMediaExtras(deps, details({ kind: 'tv', ids: { tmdb: '1', imdb: null, tvdb: '42' } }), null, {
      ...cloudTarget,
      localizedArtwork: false,
    })
    expect(metadataAddons.fanartLogo).toHaveBeenLastCalledWith(fanartTarget, { kind: 'tv', tvdbId: '42' }, null)
    metadataAddons.fanartLogo.mockClear()
    await enrichMediaExtras(
      deps,
      details({ kind: 'tv', ids: { tmdb: '1', imdb: null, tvdb: null } }),
      null,
      cloudTarget,
    )
    await enrichMediaExtras(deps, details({ logoUrl: 'https://tmdb/logo.png' }), null, cloudTarget)
    await expect(enrichMediaExtras(deps, details(), 'https://tmdb/ja.png', cloudTarget)).resolves.toMatchObject({
      logoUrl: 'https://tmdb/ja.png',
    })
    expect(metadataAddons.fanartLogo).not.toHaveBeenCalled()
  })

  it('records AirMeta backoff for fanart logos and skips reads until it expires', async () => {
    const { deps, metadataAddons } = createDeps([], {}, [...MEDIA_PROVIDERS, 'fanart'])
    const siteSettings = createMemorySiteSettings()
    const raise = vi.spyOn(siteSettings, 'raise')
    const runtime: Deps = { ...deps, siteSettings }
    metadataAddons.fanartLogo.mockRejectedValueOnce(new MetadataBusyError(60))

    await expect(enrichMediaExtras(runtime, details(), null, cloudTarget)).resolves.toMatchObject({ logoUrl: null })
    const [, busyUntil, noted] = raise.mock.calls[0]
    expect(busyUntil - noted).toBe(60_000)
    expect(await siteSettings.get('metadata_busy_until')).toBe(busyUntil)
    await expect(enrichMediaExtras(runtime, details(), null, cloudTarget)).resolves.toMatchObject({ logoUrl: null })
    expect(metadataAddons.fanartLogo).toHaveBeenCalledTimes(1)

    await siteSettings.delete(['metadata_busy_until'], Date.now())
    await expect(enrichMediaExtras(runtime, details(), null, cloudTarget)).resolves.toMatchObject({
      logoUrl: 'https://assets.fanart.tv/logo.png',
    })
    expect(metadataAddons.fanartLogo).toHaveBeenCalledTimes(2)
  })

  it('adds each score once, OMDb first, and MDBList for the sources OMDb does not have', async () => {
    const { deps } = createDeps([
      { id: 'omdb', enabled: true, apiKey: 'omdb-key', updatedAt: null },
      { id: 'mdblist', enabled: true, apiKey: 'mdblist-key', updatedAt: null },
    ])
    const enriched = await enrichMediaExtras(deps, details(), null, cloudTarget)
    expect(enriched.externalRatings.map((rating) => `${rating.source} ${rating.value}`)).toEqual([
      'imdb 8.5/10',
      'rottenTomatoes 92%',
      'letterboxd 4.4/5',
      'trakt 86%',
    ])
  })

  it('reads a turned-on Bangumi through AirMeta when AirMeta serves it, and its public API otherwise [spec: metadata/title-changing-source-starts-off]', async () => {
    const turnedOn = [{ id: 'bangumi' as const, enabled: true, apiKey: null, updatedAt: null }]
    const anime = details({ kind: 'tv', originalTitle: '葬送のフリーレン', language: 'JA', genres: ['Animation'] })

    const served = createDeps(turnedOn, {}, [...MEDIA_PROVIDERS, 'bangumi'])
    await enrichMediaExtras(served.deps, anime, null, cloudTarget)
    expect(served.metadataAddons.bangumiSearch).toHaveBeenCalledWith(
      { baseUrl: 'https://metadata.app.test/api/mirrors/bangumi', viaAirMeta: true },
      '葬送のフリーレン',
    )
    expect((await listMetadataAddons(served.deps)).find((addon) => addon.id === 'bangumi')).toMatchObject({
      enabled: true,
      servedByAirMeta: true,
    })
    await readMetadataSample(served.deps, 'bangumi')
    expect(served.metadataAddons.bangumiSubject).toHaveBeenCalledWith(
      { baseUrl: 'https://metadata.app.test/api/mirrors/bangumi', viaAirMeta: true },
      400602,
    )

    const notServed = createDeps(turnedOn)
    await enrichMediaExtras(notServed.deps, anime, null, cloudTarget)
    expect(notServed.metadataAddons.bangumiSearch).toHaveBeenCalledWith(
      { baseUrl: 'https://api.bgm.tv', viaAirMeta: false },
      '葬送のフリーレン',
    )

    const untouched = createDeps([], {}, [...MEDIA_PROVIDERS, 'bangumi'])
    await enrichMediaExtras(untouched.deps, anime, null, cloudTarget)
    expect(untouched.metadataAddons.bangumiSearch).not.toHaveBeenCalled()
  })

  it('keeps empty extras when an add-on cannot answer', async () => {
    const { deps, metadataAddons } = createDeps([
      { id: 'omdb', enabled: true, apiKey: 'omdb-key', updatedAt: null },
      { id: 'fanart', enabled: true, apiKey: 'fanart-key', updatedAt: null },
      { id: 'bangumi', enabled: true, apiKey: null, updatedAt: null },
    ])
    metadataAddons.omdbRatings.mockRejectedValueOnce(new Error('down'))
    metadataAddons.fanartLogo.mockRejectedValueOnce(new Error('down'))
    metadataAddons.bangumiSearch.mockRejectedValueOnce(new Error('down'))
    const item = details({ language: 'JA', genres: ['Animation'] })
    await expect(enrichMediaExtras(deps, item, null, cloudTarget)).resolves.toEqual({
      externalRatings: [],
      logoUrl: null,
      title: null,
    })
  })

  it('gives no Bangumi name or score when the answer is another title [spec: title/bangumi-same-title]', async () => {
    const { deps, metadataAddons } = createDeps([{ id: 'bangumi', enabled: true, apiKey: null, updatedAt: null }])
    const doraemon = {
      id: 473,
      name: 'ドラえもん のび太の恐竜2006',
      nameCn: '哆啦A梦：大雄的恐龙2006',
      score: 7.4,
      imageUrl: null,
      releaseYear: 2006,
    }
    metadataAddons.bangumiSearch.mockResolvedValueOnce(doraemon)
    const anime = details({
      kind: 'movie',
      title: 'Takopi',
      originalTitle: '映画『タコピーの原罪 -ありがとう、また明日-』',
      releaseYear: '2026',
      language: 'JA',
      genres: ['Animation'],
    })
    await expect(enrichMediaExtras(deps, anime, null, cloudTarget)).resolves.toEqual({
      externalRatings: [],
      logoUrl: null,
      title: null,
    })
  })

  it('matches an anime Bangumi answer by title and release year [spec: title/bangumi-same-title]', async () => {
    const { deps, metadataAddons } = createDeps([{ id: 'bangumi', enabled: true, apiKey: null, updatedAt: null }])
    const anime = details({
      kind: 'tv',
      title: 'HUNTER×HUNTER',
      originalTitle: 'HUNTER×HUNTER',
      releaseYear: '2011',
      language: 'JA',
      genres: ['Animation'],
    })
    const older = {
      id: 1,
      name: 'HUNTER×HUNTER',
      nameCn: '全职猎人',
      score: 9,
      imageUrl: null,
      releaseYear: 1999,
    }
    metadataAddons.bangumiSearch.mockResolvedValueOnce(older)
    await expect(enrichMediaExtras(deps, anime, null, cloudTarget)).resolves.toEqual({
      externalRatings: [],
      logoUrl: null,
      title: null,
    })
    const matching = {
      id: 2,
      name: 'HUNTER×HUNTER',
      nameCn: '猎人',
      score: 8.8,
      imageUrl: null,
      releaseYear: 2011,
    }
    metadataAddons.bangumiSearch.mockResolvedValueOnce(matching)
    const enriched = await enrichMediaExtras(deps, anime, null, cloudTarget)
    expect(enriched.title).toBe('猎人')
    expect(enriched.externalRatings).toEqual([{ source: 'bangumi', value: '8.8', url: 'https://bgm.tv/subject/2' }])
  })

  it('gives anime its Bangumi score and Chinese name when TMDB has none', async () => {
    const { deps, metadataAddons } = createDeps([{ id: 'bangumi', enabled: true, apiKey: null, updatedAt: null }])
    const anime = details({
      kind: 'tv',
      title: 'Sousou no Frieren',
      originalTitle: '葬送のフリーレン',
      language: 'JA',
      genres: ['动画'],
    })
    const enriched = await enrichMediaExtras(deps, anime, null, cloudTarget)
    expect(metadataAddons.bangumiSearch).toHaveBeenCalledWith(
      { baseUrl: 'https://api.bgm.tv', viaAirMeta: false },
      '葬送のフリーレン',
    )
    expect(enriched.title).toBe('葬送的芙莉莲')
    expect(enriched.externalRatings).toEqual([
      { source: 'bangumi', value: '9.0', url: 'https://bgm.tv/subject/400602' },
    ])

    await expect(
      enrichMediaExtras(deps, { ...anime, title: '葬送的芙莉莲' }, null, cloudTarget),
    ).resolves.toMatchObject({ title: null })
    const english: SourceTarget = { ...cloudTarget, language: 'en-US' }
    await expect(enrichMediaExtras(deps, anime, null, english)).resolves.toMatchObject({ title: null })
    metadataAddons.bangumiSearch.mockClear()
    await enrichMediaExtras(deps, details({ language: 'JA', genres: ['Drama'] }), null, cloudTarget)
    expect(metadataAddons.bangumiSearch).not.toHaveBeenCalled()
  })
})
