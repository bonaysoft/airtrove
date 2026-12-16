import { zValidator } from '@hono/zod-validator'
import { boundedCollection, idParamsSchema, requireMergePatch } from '@server/kernel/http'
import type { Hono } from 'hono'
import { z } from 'zod'

import {
  checkMusicSourceHealth,
  connectMusicSource,
  deleteMusicSource,
  getMusicIndex,
  getMusicSource,
  listMusicSources,
  updateMusicSource,
} from '../usecases/music-sources'
import type { AcquisitionEnv } from './env'

const musicSourcePatchSchema = z
  .object({ enabled: z.boolean().optional(), priority: z.number().int().min(1).max(99).optional() })
  .strict()
  .refine((value) => value.enabled !== undefined || value.priority !== undefined)

export function registerMusicSourceRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/music-index', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getMusicIndex(c.get('deps')))
  })
  routes.post(
    '/music-index/connections',
    zValidator('json', z.object({ platform: z.string().min(1).max(64) }).strict()),
    async (c) => {
      const source = await connectMusicSource(c.get('deps'), c.env, c.req.valid('json').platform)
      c.header('Location', new URL(`/api/music-sources/${source.id}`, c.req.url).href)
      return c.json(source, 201)
    },
  )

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

  routes.get('/music-sources/:id/health', zValidator('param', idParamsSchema), async (c) => {
    const check = await checkMusicSourceHealth(c.get('deps'), c.env, c.req.valid('param').id)
    c.header('Cache-Control', 'private, no-store')
    return c.json(check)
  })
}
