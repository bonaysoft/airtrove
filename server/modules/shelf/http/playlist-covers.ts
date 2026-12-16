import { zValidator } from '@hono/zod-validator'
import { problem } from '@server/kernel/http'
import type { Hono } from 'hono'
import { z } from 'zod'
import { readPlaylistCollage } from '../usecases/playlist-cover'
import type { PublicShelfEnv } from './env'

const coverParamsSchema = z.object({
  playlistId: z.string().trim().min(1).max(200),
  file: z.string().regex(/^[0-9a-f]{16}\.jpg$/),
})

const KEPT_FOR_GOOD = 'public, max-age=31536000, immutable'
const RETRIED_WITHIN_THE_HOUR = 'public, max-age=3600'

// [spec: playlists/collage-cover]
export function registerPublicPlaylistCoverRoutes(routes: Hono<PublicShelfEnv>) {
  routes.get('/playlist-covers/:playlistId/:file', zValidator('param', coverParamsSchema), async (c) => {
    const cache = await caches.open('playlist-covers')
    const cached = await cache.match(c.req.url)
    if (cached) return cached
    const collage = await readPlaylistCollage(c.get('deps'), c.req.valid('param').playlistId)
    if (!collage) return problem(c, 404, 'not-found', 'Playlist cover not found.')
    if ('fallback' in collage) {
      return new Response(null, {
        status: 302,
        headers: { Location: collage.fallback, 'Cache-Control': RETRIED_WITHIN_THE_HOUR },
      })
    }
    const response = new Response(collage.image.body, {
      headers: {
        'Content-Type': collage.image.headers.get('Content-Type') ?? 'image/jpeg',
        'Cache-Control': KEPT_FOR_GOOD,
      },
    })
    c.executionCtx.waitUntil(cache.put(c.req.url, response.clone()))
    return response
  })
}
