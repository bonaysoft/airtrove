import { zValidator } from '@hono/zod-validator'
import { boundedCollection, problem, readerOf } from '@server/kernel/http'
import { resolveSourceTarget } from '@server/modules/metadata'
import { EXTRAS_CONTEXT_MAX_LENGTH, parseExtrasContext } from '@shared/extras-context'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  discoverMedia,
  extrasContextFacts,
  getMediaDetails,
  getMediaExtras,
  getPersonCredits,
  getSeasonDetails,
  getWatchClickouts,
  listMediaGenres,
  listSeriesSeasons,
  searchPeople,
} from '../usecases/media'
import { catalogHref, catalogItem, catalogPage } from './catalog-representations'
import type { ViewsEnv } from './env'

const languageQuerySchema = z.object({
  language: z.string().trim().min(2).optional(),
})

const extrasQuerySchema = languageQuerySchema.extend({
  context: z.string().max(EXTRAS_CONTEXT_MAX_LENGTH).optional(),
})

const mediaDetailQuerySchema = languageQuerySchema.extend({
  watchRegion: z
    .string()
    .trim()
    .regex(/^[A-Z]{2}$/)
    .default('US'),
})

const genreQuerySchema = z.object({
  mediaType: z.enum(['movie', 'series']),
  language: z.string().trim().min(2).optional(),
})

const catalogQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(200).optional(),
    language: z.string().trim().min(2).optional(),
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce
      .number()
      .int()
      .refine((value) => value === 20, 'Page size must be 20')
      .default(20),
    orderBy: z.enum(['popularity desc', 'rating desc', 'releaseDate desc']).optional(),
    genreId: z.coerce.number().int().positive().optional(),
    originCountry: z
      .string()
      .trim()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    year: z.coerce
      .number()
      .int()
      .min(1900)
      .max(new Date().getUTCFullYear() + 2)
      .optional(),
    ratingGte: z.coerce.number().min(0).max(10).optional(),
  })
  .strict()

const mediaIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
})

const seasonParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
  seasonNumber: z.coerce.number().int().min(0),
})

const peopleQuerySchema = languageQuerySchema.extend({ q: z.string().trim().min(1).max(200) }).strict()

const personParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
})

const personQuerySchema = languageQuerySchema.extend({
  include: z.enum(['credits']).optional(),
})

export function registerMediaRoutes(routes: Hono<ViewsEnv>) {
  for (const [collection, kind] of [
    ['movies', 'movie'],
    ['series', 'tv'],
  ] as const) {
    routes.get(`/${collection}`, zValidator('query', catalogQuerySchema), async (c) => {
      const { q, orderBy, pageSize, ...input } = c.req.valid('query')
      if (
        q &&
        [orderBy, input.genreId, input.originCountry, input.year, input.ratingGte].some((value) => value !== undefined)
      ) {
        return problem(c, 422, 'validation-error', 'Keyword search cannot be combined with browse filters')
      }
      if (q) {
        const source = await resolveSourceTarget(c.get('deps'), 'tmdb', readerOf(c, input.language))
        return c.json(
          catalogPage(
            c,
            await c.get('deps').mediaProvider.searchPage(source, { query: q, page: input.page, kind }),
            pageSize,
          ),
        )
      }
      const sorts = {
        'popularity desc': 'popularity.desc',
        'rating desc': 'vote_average.desc',
        'releaseDate desc': kind === 'movie' ? 'primary_release_date.desc' : 'first_air_date.desc',
      } as const
      const result = await discoverMedia(c.get('deps'), {
        ...input,
        language: readerOf(c, input.language),
        kind,
        sortBy: sorts[orderBy ?? 'popularity desc'],
      })
      return c.json(catalogPage(c, result, pageSize))
    })
  }

  routes.get('/genres', zValidator('query', genreQuerySchema), async (c) => {
    const { mediaType, language } = c.req.valid('query')
    const genres = await listMediaGenres(c.get('deps'), mediaType === 'movie' ? 'movie' : 'tv', readerOf(c, language))
    return c.json(boundedCollection(genres))
  })

  routes.get('/people', zValidator('query', peopleQuerySchema), async (c) => {
    const { q, language } = c.req.valid('query')
    const people = await searchPeople(c.get('deps'), q, readerOf(c, language))
    return c.json(
      boundedCollection(
        people.map((person) => ({ ...person, links: { self: catalogHref(c, `/people/${person.id}`) } })),
      ),
    )
  })

  routes.get(
    '/people/:id',
    zValidator('param', personParamsSchema),
    zValidator('query', personQuerySchema),
    async (c) => {
      const { language, include } = c.req.valid('query')
      const { person, credits } = await getPersonCredits(c.get('deps'), c.req.valid('param').id, readerOf(c, language))
      const self = catalogHref(c, `/people/${person.id}`)
      return c.json({
        ...person,
        ...(include === 'credits'
          ? {
              credits: credits.map((credit) => ({
                kind: credit.kind,
                role: credit.role,
                media: catalogItem(c, credit.media),
              })),
            }
          : {}),
        links: { self, credits: `${self}/credits` },
      })
    },
  )

  routes.get(
    '/people/:id/credits',
    zValidator('param', personParamsSchema),
    zValidator('query', languageQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { language } = c.req.valid('query')
      const { credits } = await getPersonCredits(c.get('deps'), id, readerOf(c, language))
      return c.json(
        boundedCollection(
          credits.map((credit) => ({ kind: credit.kind, role: credit.role, media: catalogItem(c, credit.media) })),
        ),
      )
    },
  )

  routes.get(
    '/movies/:id/watch-links',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', mediaDetailQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { watchRegion } = c.req.valid('query')
      const clickouts = await getWatchClickouts(c.get('deps'), 'movie', id, watchRegion)
      return c.json(boundedCollection(Object.entries(clickouts).map(([provider, href]) => ({ provider, href }))))
    },
  )

  routes.get(
    '/series/:id/watch-links',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', mediaDetailQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { watchRegion } = c.req.valid('query')
      const clickouts = await getWatchClickouts(c.get('deps'), 'tv', id, watchRegion)
      return c.json(boundedCollection(Object.entries(clickouts).map(([provider, href]) => ({ provider, href }))))
    },
  )

  routes.get(
    '/movies/:id/extras',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', extrasQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { language, context } = c.req.valid('query')
      const parsed = context === undefined ? undefined : parseExtrasContext(context)
      if (context !== undefined && !parsed) return problem(c, 422, 'validation-error', 'Invalid extras context')
      const facts = parsed ? extrasContextFacts('movie', id, parsed) : undefined
      return c.json(await getMediaExtras(c.get('deps'), 'movie', id, readerOf(c, language), facts))
    },
  )

  routes.get(
    '/movies/:id',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', mediaDetailQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { language, watchRegion } = c.req.valid('query')
      const item = await getMediaDetails(c.get('deps'), 'movie', id, watchRegion, readerOf(c, language))
      return c.json(catalogItem(c, item))
    },
  )

  routes.get(
    '/series/:id/seasons/:seasonNumber',
    zValidator('param', seasonParamsSchema),
    zValidator('query', languageQuerySchema),
    async (c) => {
      const { id, seasonNumber } = c.req.valid('param')
      const { language } = c.req.valid('query')
      const item = await getSeasonDetails(c.get('deps'), id, seasonNumber, readerOf(c, language))
      const self = catalogHref(c, `/series/${id}/seasons/${seasonNumber}`)
      return c.json({ ...item, links: { self, series: catalogHref(c, `/series/${id}`), episodes: `${self}/episodes` } })
    },
  )

  routes.get(
    '/series/:id/seasons',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', languageQuerySchema),
    async (c) => {
      const id = c.req.valid('param').id
      const seasons = await listSeriesSeasons(c.get('deps'), id, readerOf(c, c.req.valid('query').language))
      return c.json(
        boundedCollection(
          seasons.map((season) => ({
            ...season,
            links: { self: catalogHref(c, `/series/${id}/seasons/${season.seasonNumber}`) },
          })),
        ),
      )
    },
  )

  routes.get(
    '/series/:id/seasons/:seasonNumber/episodes',
    zValidator('param', seasonParamsSchema),
    zValidator('query', languageQuerySchema),
    async (c) => {
      const { id, seasonNumber } = c.req.valid('param')
      const season = await getSeasonDetails(c.get('deps'), id, seasonNumber, readerOf(c, c.req.valid('query').language))
      return c.json(
        boundedCollection(
          season.episodes.map((episode) => ({
            ...episode,
            links: { self: catalogHref(c, `/series/${id}/seasons/${seasonNumber}/episodes/${episode.episodeNumber}`) },
          })),
        ),
      )
    },
  )

  routes.get(
    '/series/:id/seasons/:seasonNumber/episodes/:episodeNumber',
    zValidator('param', seasonParamsSchema.extend({ episodeNumber: z.coerce.number().int().positive() })),
    zValidator('query', languageQuerySchema),
    async (c) => {
      const { id, seasonNumber, episodeNumber } = c.req.valid('param')
      const season = await getSeasonDetails(c.get('deps'), id, seasonNumber, readerOf(c, c.req.valid('query').language))
      const episode = season.episodes.find((item) => item.episodeNumber === episodeNumber)
      if (!episode) return problem(c, 404, 'not-found', 'Episode not found')
      return c.json({
        ...episode,
        links: {
          self: catalogHref(c, `/series/${id}/seasons/${seasonNumber}/episodes/${episodeNumber}`),
          season: catalogHref(c, `/series/${id}/seasons/${seasonNumber}`),
        },
      })
    },
  )

  routes.get(
    '/series/:id/extras',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', extrasQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { language, context } = c.req.valid('query')
      const parsed = context === undefined ? undefined : parseExtrasContext(context)
      if (context !== undefined && !parsed) return problem(c, 422, 'validation-error', 'Invalid extras context')
      const facts = parsed ? extrasContextFacts('tv', id, parsed) : undefined
      return c.json(await getMediaExtras(c.get('deps'), 'tv', id, readerOf(c, language), facts))
    },
  )

  routes.get(
    '/series/:id',
    zValidator('param', mediaIdParamsSchema),
    zValidator('query', mediaDetailQuerySchema),
    async (c) => {
      const { id } = c.req.valid('param')
      const { language, watchRegion } = c.req.valid('query')
      const item = await getMediaDetails(c.get('deps'), 'tv', id, watchRegion, readerOf(c, language))
      return c.json(catalogItem(c, item))
    },
  )
}
