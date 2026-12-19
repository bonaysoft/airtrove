import { zValidator } from '@hono/zod-validator'
import { problem } from '@server/kernel/http'
import { DownloadStreamError } from '@server/modules/acquisition'
import { INGEST_METHODS } from '@shared/ingest-plan'
import type { RequestAttemptFailedProblem } from '@shared/types/requests'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  attemptRequestRelease,
  IngestMethodUnavailableError,
  listRequestAttempts,
  RequestAttemptFailedError,
} from '../usecases/request-attempts'
import type { RequestsEnv } from './env'
import { actor, requestError } from './requests'

const paramsSchema = z.object({ requestId: z.string().uuid() })
const createSchema = z
  .object({
    releaseId: z.string().regex(/^torrent:[0-9a-f]{64}$/),
    storageId: z.string().uuid(),
    method: z.enum(INGEST_METHODS),
  })
  .strict()

// [spec: requests/manual-ingest-chosen-only] [spec: requests/manual-ingest-attempts]
export function registerRequestAttemptRoutes(routes: Hono<RequestsEnv>) {
  routes.get('/requests/:requestId/attempts', zValidator('param', paramsSchema), async (c) => {
    try {
      const items = await listRequestAttempts(c.get('deps'), actor(c), c.req.valid('param').requestId)
      c.header('Cache-Control', 'private, no-store')
      return c.json({
        items,
        pagination: { page: 1, pageSize: Math.max(1, items.length), totalItems: items.length, totalPages: 1 },
      })
    } catch (error) {
      return requestError(c, error)
    }
  })

  routes.post(
    '/requests/:requestId/attempts',
    zValidator('param', paramsSchema),
    zValidator('json', createSchema),
    async (c) => {
      const key = c.req.header('Idempotency-Key')?.trim()
      if (!key || key.length > 200)
        return problem(c, 400, 'idempotency-key-required', 'Idempotency-Key is required for a fulfilment attempt')
      try {
        const attempt = await attemptRequestRelease(c.get('deps'), c.env, actor(c), key, {
          requestId: c.req.valid('param').requestId,
          ...c.req.valid('json'),
        })
        c.header('Location', `${new URL(c.req.url).origin}/api/requests/${c.req.valid('param').requestId}/attempts`)
        return c.json(attempt, 201)
      } catch (error) {
        return attemptError(c, error)
      }
    },
  )
}

function attemptError(c: Context<RequestsEnv>, error: unknown): Response {
  if (error instanceof IngestMethodUnavailableError) {
    return problem(c, 422, 'ingest-method-unavailable', 'The release cannot be brought in that way', error.message)
  }
  if (error instanceof RequestAttemptFailedError) {
    const extensions: RequestAttemptFailedProblem = { reason: error.reason }
    return problem(c, 409, 'request-attempt-failed', 'The chosen release was not brought in', error.message, extensions)
  }
  if (error instanceof DownloadStreamError) {
    return problem(c, 409, 'request-attempt-failed', 'The chosen release was not brought in', error.message, {
      reason: null,
    } satisfies RequestAttemptFailedProblem)
  }
  return requestError(c, error)
}
