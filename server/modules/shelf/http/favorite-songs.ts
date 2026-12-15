import { zValidator } from '@hono/zod-validator'
import { pageQuery, pageResponse, pageWindow } from '@server/kernel/http'
import type { Hono } from 'hono'
import { z } from 'zod'
import { listFavoriteSongs, removeFavoriteSong, setFavoriteSong } from '../usecases/songs'
import type { ShelfEnv } from './env'
import { mediaKeyParamsSchema } from './schemas'

const favoriteTrackSchema = z.object({
  track: z.object({
    provider: z.string().trim().min(1),
    externalId: z.string().trim().min(1),
    mediaKey: z.string().trim().min(1),
    title: z.string().trim().min(1),
    artists: z.array(z.string()),
    release: z
      .object({
        id: z.string().trim().min(1),
        provider: z.string().trim().min(1),
        externalId: z.string().trim().min(1),
        title: z.string().trim().min(1),
        artists: z.array(z.string()),
        releaseDate: z.string().nullable(),
        releaseType: z.enum([
          'album',
          'single',
          'ep',
          'compilation',
          'soundtrack',
          'live',
          'broadcast',
          'other',
          'unknown',
        ]),
        providerReleaseType: z.string().nullable(),
        coverUrl: z.string().url().nullable(),
        discNumber: z.number().int().positive().nullable(),
        trackNumber: z.number().int().positive().nullable(),
      })
      .nullable(),
    coverUrl: z.string().url().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    isrcs: z.array(z.string()),
  }),
})

export function registerFavoriteSongRoutes(routes: Hono<ShelfEnv>) {
  routes.get(
    '/library/music/favorites',
    zValidator('query', pageQuery({ pageSize: 100, maxPageSize: 500 })),
    async (c) => {
      c.header('Cache-Control', 'private, no-store')
      const page = c.req.valid('query')
      const { items, total } = await listFavoriteSongs(c.get('deps'), c.get('user').id, pageWindow(page))
      return pageResponse(c, page, items, total)
    },
  )

  routes.put(
    '/library/music/favorites/tracks/:mediaKey',
    zValidator('param', mediaKeyParamsSchema),
    zValidator('json', favoriteTrackSchema),
    async (c) => {
      const input = c.req.valid('json')
      if (input.track.mediaKey !== c.req.valid('param').mediaKey)
        return c.json({ error: 'Track identity does not match the resource URI.' }, 422)
      await setFavoriteSong(c.get('deps'), c.get('user').id, input.track)
      return c.body(null, 204)
    },
  )

  routes.delete('/library/music/favorites/tracks/:mediaKey', zValidator('param', mediaKeyParamsSchema), async (c) => {
    await removeFavoriteSong(c.get('deps'), c.get('user').id, c.req.valid('param').mediaKey)
    return c.body(null, 204)
  })
}
