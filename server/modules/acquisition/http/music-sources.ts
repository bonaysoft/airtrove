import { zValidator } from '@hono/zod-validator'
import { boundedCollection, idParamsSchema, requireMergePatch } from '@server/kernel/http'
import type { Hono } from 'hono'
import { z } from 'zod'
import { parseMusicProxy } from '../domain/music-proxy'
import {
  checkMusicSourceHealth,
  deleteMusicSource,
  getMusicSource,
  getMusicSourceProxy,
  listMusicSourcePlatforms,
  listMusicSources,
  setMusicSourceProxy,
  updateMusicSource,
} from '../usecases/music-sources'
import type { AcquisitionEnv } from './env'

const musicSourcePatchSchema = z
  .object({ enabled: z.boolean().optional(), priority: z.number().int().min(1).max(99).optional() })
  .strict()
  .refine((value) => value.enabled !== undefined || value.priority !== undefined)

const musicSourceProxySchema = z
  .object({
    url: z
      .string()
      .max(2048)
      .refine((value) => parseMusicProxy(value) !== null, 'Use an http:// or socks5:// proxy address.'),
  })
  .strict()

export function registerMusicSourceRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/music-source-platforms', (c) => c.json(boundedCollection(listMusicSourcePlatforms(c.get('deps')))))

  routes.get('/music-sources', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(boundedCollection(await listMusicSources(c.get('deps'))))
  })

  routes.get('/music-sources/:id', zValidator('param', idParamsSchema), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getMusicSource(c.get('deps'), c.req.valid('param').id))
  })

  routes.patch(
    '/music-sources/:id',
    zValidator('param', idParamsSchema),
    zValidator('json', musicSourcePatchSchema),
    async (c) => {
      const unsupported = requireMergePatch(c)
      if (unsupported) return unsupported
      return c.json(await updateMusicSource(c.get('deps'), c.req.valid('param').id, c.req.valid('json')))
    },
  )

  routes.delete('/music-sources/:id', zValidator('param', idParamsSchema), async (c) => {
    await deleteMusicSource(c.get('deps'), c.req.valid('param').id)
    return c.body(null, 204)
  })

  routes.get('/music-sources/:id/proxy', zValidator('param', idParamsSchema), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getMusicSourceProxy(c.get('deps'), c.req.valid('param').id))
  })

  routes.put(
    '/music-sources/:id/proxy',
    zValidator('param', idParamsSchema),
    zValidator('json', musicSourceProxySchema),
    async (c) => c.json(await setMusicSourceProxy(c.get('deps'), c.req.valid('param').id, c.req.valid('json').url)),
  )

  routes.delete('/music-sources/:id/proxy', zValidator('param', idParamsSchema), async (c) => {
    await setMusicSourceProxy(c.get('deps'), c.req.valid('param').id, null)
    return c.body(null, 204)
  })

  routes.get('/music-sources/:id/health', zValidator('param', idParamsSchema), async (c) => {
    const check = await checkMusicSourceHealth(c.get('deps'), c.env, c.req.valid('param').id)
    c.header('Cache-Control', 'private, no-store')
    return c.json(check)
  })
}
