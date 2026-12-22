import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { metadataPreferences } from '@server/test-support/site-settings'
import { parseExtrasContext } from '@shared/extras-context'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import {
  discoverMedia,
  extrasContextFacts,
  getMediaDetails,
  getMediaExtras,
  getPopularMedia,
  getTrendingMedia,
  listMediaGenres,
  listSeriesSeasons,
  searchMedia,
} from './media'

const cloudTarget = { baseUrl: 'https://metadata.app.test/api/mirrors/tmdb', language: 'zh-CN' }

function createDeps() {
  const mediaProvider = {
    search: vi.fn(async () => []),
    trending: vi.fn(async () => []),
    popular: vi.fn(async () => []),
    genres: vi.fn(async () => []),
  }
  const deps = {
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: { baseUrl: () => cloudTarget.baseUrl, providers: async () => ['tmdb'] },
    mediaProvider,
  } as never as Deps
  return { deps, mediaProvider }
}

describe('media reads', () => {
  it('reads TMDB through the resolved source target in the requested language', async () => {
    const { deps, mediaProvider } = createDeps()

    await searchMedia(deps, 'Dune', 'zh-CN')
    await getTrendingMedia(deps, 'zh-CN')
    await getPopularMedia(deps, 'movie', 'zh-CN')
    await listMediaGenres(deps, 'tv', 'zh-CN')

    expect(mediaProvider.search).toHaveBeenCalledWith(cloudTarget, 'Dune')
    expect(mediaProvider.trending).toHaveBeenCalledWith(cloudTarget)
    expect(mediaProvider.popular).toHaveBeenCalledWith(cloudTarget, 'movie')
    expect(mediaProvider.genres).toHaveBeenCalledWith(cloudTarget, 'tv')
  })
})

describe('display language preference', () => {
  function withPreferences(language: 'zh-CN' | 'en-US' | 'original' | null, localizedArtwork = true) {
    const item = { id: 1, kind: 'movie', title: '千与千寻', originalTitle: '千と千尋の神隠し' }
    const mediaProvider = {
      search: vi.fn(async () => [item]),
      trending: vi.fn(async () => [item]),
      popular: vi.fn(async () => [item]),
      discover: vi.fn(async () => ({ results: [item], page: 1, totalPages: 1, totalResults: 1 })),
      details: vi.fn(async (source: { language: string; originalLanguage?: boolean }) => ({
        ...item,
        title: source.originalLanguage ? '千と千尋の神隠し' : 'Spirited Away',
        overview: source.originalLanguage ? '日本語のあらすじ' : 'English overview',
        language: 'JA',
        genres: [],
        logoUrl: null,
        ids: { tmdb: '1', imdb: null, tvdb: null },
      })),
      titleExtras: vi.fn(async () => ({
        facts: {
          kind: 'movie' as const,
          id: 1,
          title: 'Spirited Away',
          originalTitle: '千と千尋の神隠し',
          language: 'JA',
          originalLanguageCode: 'ja',
          genres: [],
          ids: { tmdb: '1', imdb: null, tvdb: null },
          collectionId: null,
          directorId: null,
          logoUrl: null,
          hasPreferredLogo: false,
        },
        collection: { id: 10, name: 'Ghibli', parts: [item] },
        directorFilms: [item],
        logoUrl: null,
      })),
      seasons: vi.fn(async () => [{ id: 10, seasonNumber: 1, title: 'Season 1' }]),
    }
    const deps = {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => cloudTarget.baseUrl, providers: async () => ['tmdb'] },
      metadataSettingsRepo: { listAddons: async () => [] },
      siteSettings: createMemorySiteSettings({
        metadata_preferences: metadataPreferences({ language, localizedArtwork }),
      }),
      userSettings: createMemoryUserSettings(),
      mediaProvider,
    } as never as Deps
    return { deps, mediaProvider }
  }

  it("the admin's language decides over the reader's, and artwork follows the preference", async () => {
    const { deps, mediaProvider } = withPreferences('en-US', false)
    await searchMedia(deps, 'x', 'zh-CN')
    expect(mediaProvider.search).toHaveBeenCalledWith(
      { baseUrl: cloudTarget.baseUrl, language: 'en-US', localizedArtwork: false },
      'x',
    )
    await expect(getMediaDetails(deps, 'movie', 1, 'US', 'zh-CN')).resolves.toMatchObject({
      title: 'Spirited Away',
      overview: 'English overview',
    })
  })

  it('shows each title in its original language in one details read', async () => {
    const { deps, mediaProvider } = withPreferences('original')
    await expect(searchMedia(deps, 'x', 'zh-CN')).resolves.toMatchObject([{ title: '千と千尋の神隠し' }])
    await expect(getTrendingMedia(deps)).resolves.toMatchObject([{ title: '千と千尋の神隠し' }])
    await expect(getPopularMedia(deps, 'movie')).resolves.toMatchObject([{ title: '千と千尋の神隠し' }])
    await expect(discoverMedia(deps, { kind: 'movie', page: 1 } as never)).resolves.toMatchObject({
      results: [{ title: '千と千尋の神隠し' }],
    })
    await expect(getMediaDetails(deps, 'movie', 1, 'US')).resolves.toMatchObject({
      title: '千と千尋の神隠し',
      overview: '日本語のあらすじ',
    })
    expect(mediaProvider.details).toHaveBeenCalledTimes(1)
    expect(mediaProvider.details).toHaveBeenLastCalledWith(
      expect.objectContaining({ language: 'en-US', originalLanguage: true }),
      'movie',
      1,
      'US',
    )
    await expect(getMediaExtras(deps, 'movie', 1)).resolves.toMatchObject({
      collection: { name: 'Ghibli', parts: [{ title: '千と千尋の神隠し' }] },
      directorFilms: [{ title: '千と千尋の神隠し' }],
      externalRatings: [],
    })
    mediaProvider.details.mockClear()
    await expect(listSeriesSeasons(deps, 99)).resolves.toMatchObject([{ seasonNumber: 1 }])
    expect(mediaProvider.seasons).toHaveBeenCalledTimes(1)
    expect(mediaProvider.details).not.toHaveBeenCalled()
  })
})

describe('extras context from core facts', () => {
  it('turns corrupt upstream values into null and cuts a long title, keeping the context valid', async () => {
    const mediaProvider = {
      details: vi.fn(async () => ({}) as never),
    }
    const deps = {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => cloudTarget.baseUrl, providers: async () => ['tmdb'] },
      metadataSettingsRepo: { listAddons: async () => [] },
      siteSettings: createMemorySiteSettings({
        metadata_preferences: metadataPreferences({ language: 'en-US' }),
      }),
      userSettings: createMemoryUserSettings(),
      mediaProvider,
    } as never as Deps
    const longTitle = 'A'.repeat(3000)
    const facts = {
      kind: 'movie' as const,
      id: 1,
      title: longTitle,
      originalTitle: longTitle,
      language: 'EN',
      originalLanguageCode: 'en',
      genres: ['Drama'],
      ids: { tmdb: '1', imdb: 'garbage/../x', tvdb: null },
      collectionId: null,
      directorId: null,
      logoUrl: null,
      hasPreferredLogo: false,
    }
    mediaProvider.details.mockResolvedValueOnce({
      id: 1,
      kind: 'movie',
      title: longTitle,
      originalTitle: longTitle,
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: null,
      rating: null,
      genres: ['Drama'],
      language: 'EN',
      logoUrl: null,
      ids: { tmdb: '1', imdb: 'garbage/../x', tvdb: null },
      coreFacts: facts,
    } as never)

    const details = await getMediaDetails(deps, 'movie', 1, 'US', 'en-US')
    expect(details).not.toHaveProperty('coreFacts')
    const context = parseExtrasContext(details.extrasContext ?? '')
    expect(context).not.toBeNull()
    expect(context?.imdb).toBeNull()
    expect(context?.title.length).toBeLessThan(3000)
  })
})

describe('release year in the extras context', () => {
  function contextDeps(releaseYear: string | null) {
    const mediaProvider = {
      details: vi.fn(async () => ({
        id: 1,
        kind: 'movie',
        title: 'HUNTER×HUNTER',
        originalTitle: 'HUNTER×HUNTER',
        overview: '',
        posterUrl: null,
        backdropUrl: null,
        releaseYear: null,
        rating: null,
        genres: ['Animation'],
        language: 'JA',
        logoUrl: null,
        ids: { tmdb: '1', imdb: null, tvdb: null },
        coreFacts: {
          kind: 'movie' as const,
          id: 1,
          title: 'HUNTER×HUNTER',
          originalTitle: 'HUNTER×HUNTER',
          language: 'JA',
          originalLanguageCode: 'ja',
          genres: ['Animation'],
          ids: { tmdb: '1', imdb: null, tvdb: null },
          collectionId: null,
          directorId: null,
          logoUrl: null,
          hasPreferredLogo: false,
          releaseYear,
        },
      })),
    }
    const deps = {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => cloudTarget.baseUrl, providers: async () => ['tmdb'] },
      metadataSettingsRepo: { listAddons: async () => [] },
      siteSettings: createMemorySiteSettings({
        metadata_preferences: metadataPreferences({ language: 'en-US' }),
      }),
      userSettings: createMemoryUserSettings(),
      mediaProvider,
    } as never as Deps
    return deps
  }

  it('carries a four-digit release year through the context, and null for a corrupt one', async () => {
    const details = await getMediaDetails(contextDeps('2011'), 'movie', 1, 'US', 'en-US')
    const context = parseExtrasContext(details.extrasContext ?? '')
    expect(context?.releaseYear).toBe('2011')
    expect(extrasContextFacts('movie', 1, context!).releaseYear).toBe('2011')

    const corrupt = await getMediaDetails(contextDeps('20x1'), 'movie', 1, 'US', 'en-US')
    const corruptContext = parseExtrasContext(corrupt.extrasContext ?? '')
    expect(corruptContext).not.toBeNull()
    expect(corruptContext?.releaseYear).toBeNull()
    expect(extrasContextFacts('movie', 1, corruptContext!).releaseYear).toBeNull()
  })

  it('still parses a context made before the release year, giving facts without a year', () => {
    const context = parseExtrasContext(
      JSON.stringify({
        title: 'HUNTER×HUNTER',
        originalTitle: 'HUNTER×HUNTER',
        language: 'JA',
        originalLanguageCode: 'ja',
        genres: ['Animation'],
        imdb: null,
        tvdb: null,
        collectionId: null,
        directorId: null,
        logoUrl: null,
        hasPreferredLogo: false,
      }),
    )
    expect(context).not.toBeNull()
    expect(extrasContextFacts('movie', 1, context!).releaseYear).toBeNull()
  })
})

describe('kept Chinese names in core', () => {
  const anime = (overrides: Record<string, unknown> = {}) => ({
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
    ids: { tmdb: '209867', imdb: null, tvdb: null },
    ...overrides,
  })

  function nameDeps(card: Record<string, unknown> | null = null) {
    const titleCards = vi.fn(async (titles: Array<{ kind: string; tmdbId: number }>) => {
      if (!card) return new Map()
      return new Map(titles.map((title) => [`tmdb:${title.kind}:${title.tmdbId}`, card]))
    })
    const details = vi.fn(async () => anime())
    const deps = {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => cloudTarget.baseUrl, providers: async () => ['tmdb'] },
      metadataSettingsRepo: {
        listAddons: async () => [{ id: 'bangumi', enabled: true, apiKey: null, updatedAt: null }],
      },
      siteSettings: createMemorySiteSettings(),
      userSettings: createMemoryUserSettings(),
      mediaProvider: { details },
      itemCards: { titleCards },
    } as never as Deps
    return { deps, details, titleCards }
  }

  it('keeps the TMDB title when there is no kept name or no library item', async () => {
    const noName = nameDeps({
      itemId: 'item-tv-209867',
      kind: 'tv',
      tmdbId: 209867,
      title: 'Sousou no Frieren',
      year: 2023,
      premiereDate: null,
      communityRating: null,
      details: {},
      held: false,
    })
    await expect(getMediaDetails(noName.deps, 'tv', 209867, 'US', 'zh-CN')).resolves.toMatchObject({
      title: 'Sousou no Frieren',
    })
    expect(noName.titleCards).toHaveBeenCalledOnce()

    const noItem = nameDeps(null)
    await expect(getMediaDetails(noItem.deps, 'tv', 209867, 'US', 'zh-CN')).resolves.toMatchObject({
      title: 'Sousou no Frieren',
    })
    expect(noItem.titleCards).toHaveBeenCalledOnce()
  })

  it('makes no itemCards lookup for an anime already named in Chinese or a non-anime', async () => {
    const chinese = nameDeps()
    chinese.details.mockResolvedValueOnce(anime({ title: '葬送的芙莉莲' }))
    await expect(getMediaDetails(chinese.deps, 'tv', 209867, 'US', 'zh-CN')).resolves.toMatchObject({
      title: '葬送的芙莉莲',
    })
    expect(chinese.titleCards).not.toHaveBeenCalled()

    const drama = nameDeps()
    drama.details.mockResolvedValueOnce(anime({ language: 'JA', genres: ['Drama'] }))
    await expect(getMediaDetails(drama.deps, 'tv', 209867, 'US', 'zh-CN')).resolves.toMatchObject({
      title: 'Sousou no Frieren',
    })
    expect(drama.titleCards).not.toHaveBeenCalled()
  })
})
