import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { problem } from '@server/kernel/http'
import { credentialsSecret } from '@server/modules/storage'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { openShareDownloadSource, ShareDownloadUnavailableError } from '../usecases/share-source'
import { InvalidShareSourceTokenError } from '../usecases/share-source-token'
import type { AcquisitionEnv } from './env'

const paramSchema = z.object({ downloadId: z.string().uuid() })

export function registerShareSourceRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/downloads/:downloadId/share-source', async (c) => {
    const params = paramSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'Download not found')
    const token = c.req.query('token')
    if (!token) return shareSourceError(c, new InvalidShareSourceTokenError())

    const method = c.req.method === 'HEAD' ? 'HEAD' : 'GET'
    try {
      const response = await openShareDownloadSource(
        c.get('deps'),
        { tokenSecret: c.env.downloadResourceRefSecret, credentialsSecret: credentialsSecret(c) },
        params.data.downloadId,
        {
          method,
          range: c.req.header('range') ?? undefined,
          token,
        },
      )
      c.header('Cache-Control', 'private, no-store')
      return response
    } catch (error) {
      return shareSourceError(c, error)
    }
  })
}

function shareSourceError(c: Context<AcquisitionEnv>, error: unknown): Response {
  c.header('Cache-Control', 'private, no-store')
  if (error instanceof InvalidShareSourceTokenError)
    return problem(c, 401, 'download-source-unauthorized', error.message)
  if (error instanceof ShareDownloadUnavailableError)
    return problem(c, 409, 'download-source-unavailable', error.message)
  if (error instanceof ResourceConflictError) return problem(c, 409, 'download-source-unavailable', error.message)
  if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
  throw error
}
