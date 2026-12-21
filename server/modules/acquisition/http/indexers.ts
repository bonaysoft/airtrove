import { zValidator } from '@hono/zod-validator'
import { boundedCollection, idParamsSchema, problem, requireMergePatch } from '@server/kernel/http'
import { INDEXER_KINDS } from '@shared/types/acquisition'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { IndexerRefusedError } from '../ports'
import {
  checkIndexerHealth,
  createIndexer,
  deleteIndexer,
  getIndexer,
  listIndexerActivity,
  listIndexers,
  readIndexerAddon,
  updateIndexer,
} from '../usecases/indexers'
import type { AcquisitionEnv } from './env'

const indexerSchema = z.object({
  description: z.string().trim().optional(),
  kind: z.enum(INDEXER_KINDS),
  endpoint: z.string().trim().url(),
  credentials: z.record(z.string(), z.string()),
  options: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  priority: z.number().int().min(1).max(99).optional(),
})
const indexerPatchSchema = indexerSchema
  .partial()
  .extend({
    description: z.string().trim().nullable().optional(),
    credentials: z.record(z.string(), z.string().nullable()).nullable().optional(),
    options: z.record(z.string(), z.string().nullable()).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0)
const addonQuerySchema = z
  .object({ url: z.string().trim().min(1).max(2000), indexerId: z.string().uuid().optional() })
  .strict()

// [spec: indexing/anynab/added-by-url]
function refused(c: Context<AcquisitionEnv>, error: unknown) {
  if (error instanceof IndexerRefusedError)
    return problem(c, 422, 'indexer-refused', 'The indexer was refused', error.message)
  throw error
}

export function registerIndexerRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/indexers/addon-manifest', zValidator('query', addonQuerySchema), async (c) => {
    const { url, indexerId } = c.req.valid('query')
    try {
      const manifest = await readIndexerAddon(c.get('deps'), url, indexerId)
      c.header('Cache-Control', 'private, no-store')
      return c.json(manifest)
    } catch (error) {
      return refused(c, error)
    }
  })

  routes.get('/indexers', async (c) => {
    const items = await listIndexers(c.get('deps'))
    return c.json(boundedCollection(items))
  })

  routes.get('/indexer-activity', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(boundedCollection(await listIndexerActivity(c.get('deps'), Date.now())))
  })

  routes.get('/indexers/:id', zValidator('param', idParamsSchema), async (c) => {
    const { id } = c.req.valid('param')
    const item = await getIndexer(c.get('deps'), id)
    if (!item) return c.json({ error: 'Indexer not found.' }, 404)
    return c.json(item)
  })

  routes.post('/indexers', zValidator('json', indexerSchema), async (c) => {
    try {
      const item = await createIndexer(c.get('deps'), c.req.valid('json'))
      c.header('Location', new URL(`/api/indexers/${item.id}`, c.req.url).toString())
      return c.json(item, 201)
    } catch (error) {
      return refused(c, error)
    }
  })

  routes.patch(
    '/indexers/:id',
    zValidator('param', idParamsSchema),
    zValidator('json', indexerPatchSchema),
    async (c) => {
      const unsupported = requireMergePatch(c)
      if (unsupported) return unsupported
      const { id } = c.req.valid('param')
      try {
        const item = await updateIndexer(c.get('deps'), id, c.req.valid('json'))
        if (!item) return c.json({ error: 'Indexer not found.' }, 404)
        return c.json(item)
      } catch (error) {
        return refused(c, error)
      }
    },
  )

  routes.delete('/indexers/:id', zValidator('param', idParamsSchema), async (c) => {
    const { id } = c.req.valid('param')
    const deleted = await deleteIndexer(c.get('deps'), id)
    if (!deleted) return c.json({ error: 'Indexer not found.' }, 404)
    return c.body(null, 204)
  })

  routes.get('/indexers/:id/health', zValidator('param', idParamsSchema), async (c) => {
    const health = await checkIndexerHealth(c.get('deps'), c.req.valid('param').id)
    if (!health) return c.json({ error: 'Connection not found.' }, 404)
    c.header('Cache-Control', 'private, no-store')
    return c.json(health)
  })
}
