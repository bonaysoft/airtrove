import { zValidator } from '@hono/zod-validator'
import { boundedCollection } from '@server/kernel/http'
import { downloadProblem, localDownloadRepresentation, prepareIndexDownload } from '@server/modules/acquisition'
import type { Hono } from 'hono'
import { z } from 'zod'
import { requestIndexTrack, selectIndexTrack } from '../usecases/music-index'
import type { RequestsEnv } from './env'
import { actor, requestError, requestRepresentation } from './requests'

const query = z.object({ q: z.string().trim().min(1).max(160) }).strict()
const selection = query.extend({ source: z.string().min(1).max(64), id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) })

export function registerMusicIndexRoutes(routes: Hono<RequestsEnv>) {
  routes.get('/music-index-tracks', zValidator('query', query), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(boundedCollection(await c.get('deps').musicIndex.search(c.req.valid('query').q)))
  })
  routes.post('/music-index-downloads', zValidator('json', selection), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    try {
      const deps = c.get('deps')
      const track = await selectIndexTrack(deps, c.req.valid('json'))
      const grant = await prepareIndexDownload(deps, c.env, c.get('principal').userId, track)
      const result = localDownloadRepresentation(c.req.url, grant)
      c.header('Location', result.links.self)
      return c.json(result, 201)
    } catch (error) {
      return downloadProblem(c, error)
    }
  })
  routes.post('/music-index-requests', zValidator('json', selection), async (c) => {
    try {
      const item = await requestIndexTrack(c.get('deps'), actor(c), c.req.valid('json'))
      const resource = requestRepresentation(c, item, false)
      c.header('Location', resource.links.self)
      return c.json(resource, 201)
    } catch (error) {
      return requestError(c, error)
    }
  })
}
