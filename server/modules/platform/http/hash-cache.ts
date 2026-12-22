import { zValidator } from '@hono/zod-validator'
import { problem, requireAdminMiddleware, requireMergePatch } from '@server/kernel/http'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { CloudUnavailableError, HashCacheRefusedError } from '../ports'
import { HashCacheAccountRequiredError, readHashCacheSettings, updateHashCacheSettings } from '../usecases/hash-cache'
import type { PlatformEnv } from './env'

const patchSchema = z.object({ isReporting: z.boolean() }).strict()

export function registerHashCacheRoutes(routes: Hono<PlatformEnv>) {
  routes.get('/hash-cache-settings', requireAdminMiddleware, async (c) => {
    c.header('Cache-Control', 'private, no-store')
    try {
      return c.json(await readHashCacheSettings(c.get('deps')))
    } catch (error) {
      return hashCacheProblem(c, error)
    }
  })

  routes.patch('/hash-cache-settings', requireAdminMiddleware, zValidator('json', patchSchema), async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    c.header('Cache-Control', 'private, no-store')
    try {
      return c.json(await updateHashCacheSettings(c.get('deps'), c.req.valid('json')))
    } catch (error) {
      return hashCacheProblem(c, error)
    }
  })
}

function hashCacheProblem(c: Context<PlatformEnv>, error: unknown) {
  if (error instanceof HashCacheAccountRequiredError)
    return problem(c, 409, 'account-required', 'The instance belongs to no cloud account', error.message)
  if (error instanceof CloudUnavailableError || error instanceof HashCacheRefusedError) {
    console.warn(
      JSON.stringify({ event: 'hash_cache.settings.failed', errorClass: error.name, message: error.message }),
    )
    return problem(
      c,
      502,
      'hash-cache-unavailable',
      'The hash cache could not be reached',
      'The cloud could not be reached or refused the request. Nothing was changed.',
    )
  }
  throw error
}
