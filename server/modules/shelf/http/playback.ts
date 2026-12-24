import { zValidator } from '@hono/zod-validator'
import { boundedCollection } from '@server/kernel/http'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { PlayTitle } from '../ports'
import { listContinueWatching } from '../usecases/continue-watching'
import { getPlayback, getSeriesPlayback, reportPlayback } from '../usecases/playback'
import type { ShelfEnv } from './env'

const titleParamsSchema = z.object({ tmdbId: z.coerce.number().int().positive() })
const episodeParamsSchema = z.object({
  tmdbId: z.coerce.number().int().positive(),
  seasonNumber: z.coerce.number().int().min(0).max(1000),
  episodeNumber: z.coerce.number().int().min(0).max(10000),
})
const reportSchema = z
  .object({
    positionSeconds: z.number().min(0).max(1_000_000),
    durationSeconds: z.number().min(0).max(1_000_000).nullable(),
    stopped: z.boolean(),
  })
  .strict()
const continueWatchingQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(40).default(12),
    language: z.string().trim().min(2).optional(),
  })
  .strict()

export function registerPlaybackRoutes(routes: Hono<ShelfEnv>) {
  const read = async (c: Context<ShelfEnv>, title: PlayTitle) => {
    const state = await getPlayback(c.get('deps'), c.get('principal').userId, title)
    c.header('Cache-Control', 'private, no-store')
    return c.json(state)
  }
  const report = async (c: Context<ShelfEnv>, title: PlayTitle, body: z.infer<typeof reportSchema>) => {
    const result = await reportPlayback(c.get('deps'), c.get('principal').userId, title, body)
    return c.json(result)
  }

  routes.get('/continue-watching', zValidator('query', continueWatchingQuerySchema), async (c) => {
    const { limit } = c.req.valid('query')
    const items = await listContinueWatching(c.get('deps'), c.get('principal').userId, limit)
    c.header('Cache-Control', 'private, no-store')
    const { items: entries, ...rest } = items
    return c.json(boundedCollection(entries, rest))
  })
  routes.get('/movie-playback-states/:tmdbId', zValidator('param', titleParamsSchema), (c) =>
    read(c, { kind: 'movie', ...c.req.valid('param') }),
  )
  routes.put(
    '/movie-playback-states/:tmdbId',
    zValidator('param', titleParamsSchema),
    zValidator('json', reportSchema),
    (c) => report(c, { kind: 'movie', ...c.req.valid('param') }, c.req.valid('json')),
  )
  routes.get('/series-playback-states/:tmdbId', zValidator('param', titleParamsSchema), async (c) => {
    const state = await getSeriesPlayback(c.get('deps'), c.get('principal').userId, c.req.valid('param').tmdbId)
    c.header('Cache-Control', 'private, no-store')
    return c.json(state)
  })
  routes.get(
    '/series-playback-states/:tmdbId/seasons/:seasonNumber/episodes/:episodeNumber',
    zValidator('param', episodeParamsSchema),
    (c) => read(c, { kind: 'episode', ...c.req.valid('param') }),
  )
  routes.put(
    '/series-playback-states/:tmdbId/seasons/:seasonNumber/episodes/:episodeNumber',
    zValidator('param', episodeParamsSchema),
    zValidator('json', reportSchema),
    (c) => report(c, { kind: 'episode', ...c.req.valid('param') }, c.req.valid('json')),
  )
}
