import { zValidator } from '@hono/zod-validator'
import { boundedCollection, problem, readerOf, setPageLinks } from '@server/kernel/http'
import { heldAlbumKeys } from '@server/modules/library'
import {
  BookProviderError,
  isAirMetaAvailable,
  MusicProviderError,
  resolveMusicLanguage,
  resolveSourceTarget,
} from '@server/modules/metadata'
import { MUSIC_CHART_COUNTRIES, MUSIC_CHART_GENRE_IDS, SPOTIFY_CHART_COUNTRIES } from '@shared/music-charts'
import type { BookSearchItem, MediaSearchItem, MusicChartItem, ResourcePage } from '@shared/types/metadata'
import type { MusicSearchItem } from '@shared/types/views'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { discoverBooks, markHeldBooks, readDoubanBookChart } from '../usecases/book-pages'
import { chartDefinitions } from '../usecases/charts'
import {
  isMusicChartSource,
  musicChartSourceAvailable,
  readCountryMusicChart,
  readListenBrainzChart,
  readMusicChart,
  readNewMusicReleases,
  readSpotifyChart,
} from '../usecases/music-charts'
import { catalogItem } from './catalog-representations'
import type { ViewsEnv } from './env'

const entriesQuery = z
  .object({
    period: z.enum(['day', 'week', 'month', 'year', 'all']).optional(),
    language: z.string().trim().min(2).max(35).optional(),
    genre: z.coerce
      .number()
      .int()
      .refine((id) => id === 0 || MUSIC_CHART_GENRE_IDS.includes(id), 'Unknown genre')
      .optional(),
    country: z.enum(MUSIC_CHART_COUNTRIES).optional(),
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(60).default(20),
  })
  .strict()

export function registerChartRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/charts', async (c) => {
    const deps = c.get('deps')
    const available = await isAirMetaAvailable(deps)
    const items = chartDefinitions
      .filter(({ source }) => source === 'tmdb' || available)
      .filter(({ source }) => !isMusicChartSource(source) || musicChartSourceAvailable(deps, source))
      .map((chart) => representation(c, chart))
    return c.json(boundedCollection(items))
  })
  routes.get('/charts/:chartId', async (c) => {
    const chart = chartDefinitions.find(({ id }) => id === c.req.param('chartId'))
    const deps = c.get('deps')
    if (
      !chart ||
      (isMusicChartSource(chart.source) && !musicChartSourceAvailable(deps, chart.source)) ||
      (chart.source !== 'tmdb' && !(await isAirMetaAvailable(deps)))
    ) {
      return problem(c, 404, 'not-found', 'Chart not found')
    }
    return c.json(representation(c, chart))
  })
  routes.get('/charts/:chartId/entries', zValidator('query', entriesQuery), async (c) => {
    const chart = chartDefinitions.find(({ id }) => id === c.req.param('chartId'))
    if (!chart) return problem(c, 404, 'not-found', 'Chart not found')
    const input = c.req.valid('query')
    const period = input.period ?? ('defaultPeriod' in chart ? chart.defaultPeriod : undefined)
    if (period && !(chart.periods as readonly string[]).includes(period)) {
      return problem(c, 422, 'validation-error', 'The requested period is not supported by this chart')
    }
    if (input.genre !== undefined && !('genres' in chart)) {
      return problem(c, 422, 'validation-error', 'This chart has no genres')
    }
    if ('countries' in chart ? !input.country : input.country !== undefined) {
      return problem(
        c,
        422,
        'validation-error',
        'countries' in chart ? 'This chart needs a country' : 'This chart has no countries',
      )
    }
    if (chart.source === 'tmdb' && input.pageSize !== 20) {
      return problem(c, 422, 'validation-error', 'Screen charts use a page size of 20')
    }
    if (isMusicChartSource(chart.source) && input.pageSize > 50) {
      return problem(c, 422, 'validation-error', 'Music charts support a page size of up to 50')
    }
    let result: ResourcePage<MediaSearchItem | BookSearchItem | MusicSearchItem | MusicChartItem>
    const pageSize =
      chart.source === 'openlibrary' || chart.source === 'doubanbook' ? Math.min(input.pageSize, 40) : input.pageSize
    let ranks: number[] | undefined
    try {
      const deps = c.get('deps')
      const musicPaging = {
        page: input.page,
        pageSize: input.pageSize,
        language: isMusicChartSource(chart.source)
          ? await resolveMusicLanguage(deps, c.get('principal').userId)
          : undefined,
      }
      if (chart.source === 'tmdb') {
        const source = await resolveSourceTarget(deps, 'tmdb', readerOf(c, input.language))
        const chartPage = await deps.mediaProvider.chartPage(source, {
          chart: chart.id === 'screen-trending' ? 'trending' : 'popular',
          kind: chart.id === 'movies-popular' ? 'movie' : chart.id === 'series-popular' ? 'tv' : undefined,
          period: period as 'day' | 'week' | undefined,
          page: input.page,
        })
        result = chartPage
        ranks = chartPage.ranks
      } else if (chart.source === 'openlibrary') {
        const periods = { day: 'daily', week: 'weekly', month: 'monthly', year: 'yearly' } as const
        result = await discoverBooks(deps, {
          mode: 'trending',
          period: periods[period as keyof typeof periods],
          page: input.page,
          pageSize,
          language: input.language,
        })
      } else if (chart.source === 'doubanbook') {
        const [page, files] = await Promise.all([
          readDoubanBookChart(deps, {
            list: chart.id === 'books-douban-top250' ? 'top250' : 'latest',
            page: input.page,
            pageSize,
            language: input.language,
          }),
          deps.bookLibraryRepo.listFiles(),
        ])
        result = { ...page, results: markHeldBooks(page.results, new Set(files.map(({ book }) => book.bookKey))) }
      } else if (chart.source === 'kworb') {
        if (!SPOTIFY_CHART_COUNTRIES.includes(input.country as (typeof SPOTIFY_CHART_COUNTRIES)[number])) {
          return problem(c, 422, 'validation-error', 'Spotify does not chart this country')
        }
        result = await readSpotifyChart(deps, {
          country: input.country as string,
          ...musicPaging,
        })
      } else if (chart.source === 'applemusic') {
        result = await readCountryMusicChart(deps, {
          country: input.country as string,
          kind: chart.id === 'songs-country' ? 'songs' : 'albums',
          ...musicPaging,
        })
      } else if (chart.source === 'deezer') {
        result =
          chart.id === 'albums-new'
            ? await readNewMusicReleases(deps, musicPaging)
            : await readMusicChart(deps, {
                kind: chart.id === 'songs-top' ? 'tracks' : chart.id === 'artists-top' ? 'artists' : 'albums',
                genreId: input.genre ?? 0,
                ...musicPaging,
              })
      } else {
        result = await readListenBrainzChart(deps, {
          range: period === 'all' ? 'all_time' : (period as 'week' | 'month' | 'year'),
          kind: chart.id === 'recordings-popular' ? 'tracks' : 'albums',
          ...musicPaging,
        })
      }
    } catch (error) {
      if (error instanceof MusicProviderError && error.code === 'CHART_UNAVAILABLE') {
        return problem(c, 404, 'not-found', 'Chart not found')
      }
      if (error instanceof BookProviderError && error.status === 404) {
        return problem(c, 404, 'not-found', 'Book chart not found')
      }
      if (error instanceof BookProviderError || error instanceof MusicProviderError) {
        return problem(c, error.status === 429 ? 429 : 502, 'upstream-unavailable', 'The chart provider is unavailable')
      }
      throw error
    }
    const held = MUSIC_CHART_SOURCES.has(chart.source)
      ? await heldAlbumKeys(
          c.get('deps'),
          (result.results as MusicChartItem[]).flatMap((item) => (item.resourceType === 'album' ? [item.pageKey] : [])),
        )
      : null
    const items = result.results.map((item, index) => ({
      rank: ranks?.[index] ?? ('rank' in item ? item.rank : undefined) ?? (input.page - 1) * pageSize + index + 1,
      item: catalogItem(c, held ? { ...item, held: held.has((item as MusicChartItem).pageKey) } : item),
    }))
    if (chart.source === 'tmdb') setPageLinks(c, { page: result.page, pageSize: input.pageSize }, result.totalResults)
    if (
      !['tmdb', 'deezer', 'applemusic', 'kworb', 'doubanbook', 'listenbrainz'].includes(chart.source) ||
      chart.id === 'screen-trending'
    )
      return c.json({ items, pagination: { page: input.page, pageSize } })
    return c.json({
      items,
      pagination: {
        page: result.page,
        pageSize,
        totalItems: result.totalResults,
        totalPages: result.totalPages,
      },
    })
  })
}

const MUSIC_CHART_SOURCES: ReadonlySet<string> = new Set(['deezer', 'applemusic', 'kworb', 'listenbrainz'])

function representation(c: Context<ViewsEnv>, chart: (typeof chartDefinitions)[number]) {
  const self = new URL(`/api/charts/${chart.id}`, c.req.url).toString()
  return { ...chart, links: { self, entries: `${self}/entries` } }
}
