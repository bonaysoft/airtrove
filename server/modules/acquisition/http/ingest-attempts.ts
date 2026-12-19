import { zValidator } from '@hono/zod-validator'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { isAdministrator, problem, type RequestEnv } from '@server/kernel/http'
import { INGEST_METHODS } from '@shared/ingest-plan'
import { parseTmdbMediaKey } from '@shared/media-key'
import type { IngestAttemptFailedProblem } from '@shared/types/acquisition'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { DownloadStreamError } from '../usecases/download-streams'
import {
  findListedRelease,
  getIngestAttempt,
  IngestAttemptFailedError,
  IngestMethodUnavailableError,
  ingestChosenShare,
} from '../usecases/share-ingest'
import type { AcquisitionEnv } from './env'

const createSchema = z
  .object({
    releaseId: z.string().regex(/^torrent:[0-9a-f]{64}$/),
    storageId: z.string().uuid(),
    method: z.enum(INGEST_METHODS),
    mediaKey: z
      .string()
      .trim()
      .refine((value) => parseTmdbMediaKey(value) !== null, 'must be a film or series key'),
  })
  .strict()
const paramsSchema = z.object({ id: z.string().uuid() })

// [spec: requests/manual-ingest-without-request]
export function registerIngestAttemptRoutes(routes: Hono<AcquisitionEnv>) {
  routes.use('/ingest-attempts', administratorOnly)
  routes.use('/ingest-attempts/*', administratorOnly)
  routes.post('/ingest-attempts', zValidator('json', createSchema), async (c) => {
    const key = c.req.header('Idempotency-Key')?.trim()
    if (!key || key.length > 200)
      return problem(c, 400, 'idempotency-key-required', 'Idempotency-Key is required for an ingest attempt')
    const input = c.req.valid('json')
    const userId = c.get('principal').userId
    try {
      const release = await findListedRelease(c.get('deps'), userId, input.releaseId)
      const attempt = await ingestChosenShare(c.get('deps'), c.env, key, {
        release,
        storageId: input.storageId,
        method: input.method,
        mediaKey: input.mediaKey,
        requestId: null,
        forUserId: userId,
      })
      c.header('Location', `${new URL(c.req.url).origin}/api/ingest-attempts/${attempt.id}`)
      return c.json(attempt, 201)
    } catch (error) {
      const handled = ingestAttemptProblem(c, error)
      if (handled) return handled
      if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
      if (error instanceof ResourceConflictError) return problem(c, 409, 'ingest-conflict', error.message)
      throw error
    }
  })

  routes.get('/ingest-attempts/:id', zValidator('param', paramsSchema), async (c) => {
    const attempt = await getIngestAttempt(c.get('deps'), c.req.valid('param').id)
    if (!attempt) return problem(c, 404, 'not-found', 'Ingest attempt not found')
    c.header('Cache-Control', 'private, no-store')
    return c.json(attempt)
  })
}

const administratorOnly: MiddlewareHandler<AcquisitionEnv> = async (c, next) => {
  if (!isAdministrator(c)) return problem(c, 403, 'administrator-required', 'Administrator access required')
  await next()
}

export function ingestAttemptProblem<E extends RequestEnv>(c: Context<E>, error: unknown): Response | null {
  if (error instanceof IngestMethodUnavailableError) {
    return problem(c, 422, 'ingest-method-unavailable', 'The release cannot be brought in that way', error.message)
  }
  if (error instanceof IngestAttemptFailedError || error instanceof DownloadStreamError) {
    const extensions: IngestAttemptFailedProblem = {
      reason: error instanceof IngestAttemptFailedError ? error.reason : null,
    }
    return problem(c, 409, 'ingest-attempt-failed', 'The chosen release was not brought in', error.message, extensions)
  }
  return null
}
