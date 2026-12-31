import { readResourceConfig } from '@server/config'
import { problem, requireAdminMiddleware } from '@server/kernel/http'
import { credentialsSecret } from '@server/modules/storage'
import { UPLOAD_ROUTES } from '@shared/types/storage'
import type { Hono } from 'hono'
import { z } from 'zod'
import { measureUpload } from '../usecases/upload-test'
import type { AcquisitionEnv } from './env'

const input = z.strictObject({ downloaderId: z.uuid(), route: z.enum(UPLOAD_ROUTES) })

export function registerUploadTests(routes: Hono<AcquisitionEnv>) {
  routes.post('/storages/:storageId/upload-tests', requireAdminMiddleware, async (c) => {
    const parsed = input.safeParse(await c.req.json().catch(() => null))
    const storageId = c.req.param('storageId')
    if (!parsed.success || !z.uuid().safeParse(storageId).success)
      return problem(c, 422, 'validation-error', 'Invalid upload test')
    const { downloaderId, route } = parsed.data
    try {
      const deps = c.get('deps')
      const work = measureUpload(
        deps,
        credentialsSecret(c),
        readResourceConfig(c.env).resourceUrl,
        storageId,
        downloaderId,
        route,
      )
      deps.defer?.(() =>
        work.then(
          () => {},
          () => {},
        ),
      )
      return c.json(await work)
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'offline' || error.message === 'unsupported')
          return problem(
            c,
            409,
            'upload-test-unavailable',
            'Choose an online download node that supports upload tests.',
          )
        if (error.message === 'unsupported-drive')
          return problem(c, 422, 'validation-error', 'This drive does not support this upload line.')
      }
      return problem(c, 502, 'upload-test-failed', 'The upload test could not finish.')
    }
  })
}
