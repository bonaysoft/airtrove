import { zValidator } from '@hono/zod-validator'
import { boundedCollection, requireMergePatch } from '@server/kernel/http'
import { MEDIA_SOURCE_CONNECTIONS, MEDIA_SOURCE_KINDS, METADATA_ADDON_IDS } from '@shared/types/metadata'
import { Hono } from 'hono'
import { z } from 'zod'
import { listMetadataAddons, updateMetadataAddon } from '../usecases/addons'
import {
  checkMediaSourceHealth,
  createMediaSource,
  deleteMediaSource,
  getAppRuntimeConfig,
  getMediaSource,
  listMediaSources,
  updateMediaSource,
} from '../usecases/sources'
import type { MetadataEnv } from './env'

const idParamsSchema = z.object({ id: z.string().trim().min(1) })
const mediaSourceSchema = z.object({
  description: z.string().trim().optional(),
  kind: z.enum(MEDIA_SOURCE_KINDS),
  connection: z.enum(MEDIA_SOURCE_CONNECTIONS).optional(),
  credentials: z.record(z.string(), z.string()),
  options: z.record(z.string(), z.string()),
  enabled: z.boolean(),
})
const mediaSourcePatchSchema = mediaSourceSchema
  .partial()
  .extend({
    description: z.string().trim().nullable().optional(),
    credentials: z.record(z.string(), z.string().nullable()).nullable().optional(),
    options: z.record(z.string(), z.string().nullable()).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0)

export const metadataRoutes = new Hono<MetadataEnv>()

metadataRoutes.get('/config', async (c) => {
  const config = await getAppRuntimeConfig(c.get('deps'))
  c.header('Cache-Control', 'private, no-store')
  return c.json(config)
})

metadataRoutes.get('/media-sources', async (c) => {
  const items = await listMediaSources(c.get('deps'))
  return c.json(boundedCollection(items))
})

metadataRoutes.get('/media-sources/:id', zValidator('param', idParamsSchema), async (c) => {
  const { id } = c.req.valid('param')
  const item = await getMediaSource(c.get('deps'), id)
  if (!item) return c.json({ error: 'Media source not found.' }, 404)
  return c.json(item)
})

metadataRoutes.post('/media-sources', zValidator('json', mediaSourceSchema), async (c) => {
  const item = await createMediaSource(c.get('deps'), c.req.valid('json'))
  c.header('Location', new URL(`/api/media-sources/${item.id}`, c.req.url).toString())
  return c.json(item, 201)
})

metadataRoutes.patch(
  '/media-sources/:id',
  zValidator('param', idParamsSchema),
  zValidator('json', mediaSourcePatchSchema),
  async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    const { id } = c.req.valid('param')
    const item = await updateMediaSource(c.get('deps'), id, c.req.valid('json'))
    if (!item) return c.json({ error: 'Media source not found.' }, 404)
    return c.json(item)
  },
)

metadataRoutes.delete('/media-sources/:id', zValidator('param', idParamsSchema), async (c) => {
  const { id } = c.req.valid('param')
  const deleted = await deleteMediaSource(c.get('deps'), id)
  if (!deleted) return c.json({ error: 'Media source not found.' }, 404)
  return c.body(null, 204)
})

metadataRoutes.get('/media-sources/:id/health', zValidator('param', idParamsSchema), async (c) => {
  const health = await checkMediaSourceHealth(c.get('deps'), c.req.valid('param').id)
  if (!health) return c.json({ error: 'Connection not found.' }, 404)
  c.header('Cache-Control', 'private, no-store')
  return c.json(health)
})

const addonParams = z.object({ id: z.enum(METADATA_ADDON_IDS) })
const addonPatch = z
  .object({ enabled: z.boolean().optional(), apiKey: z.string().max(200).optional() })
  .refine((value) => Object.keys(value).length > 0)

metadataRoutes.get('/metadata-addons', async (c) => c.json(boundedCollection(await listMetadataAddons(c.get('deps')))))

metadataRoutes.patch(
  '/metadata-addons/:id',
  zValidator('param', addonParams),
  zValidator('json', addonPatch),
  async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    return c.json(await updateMetadataAddon(c.get('deps'), c.req.valid('param').id, c.req.valid('json')))
  },
)
