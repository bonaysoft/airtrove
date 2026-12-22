import { zValidator } from '@hono/zod-validator'
import { ResourceNotFoundError, UpstreamNotFoundError } from '@server/kernel/errors'
import {
  boundedCollection,
  idParamsSchema,
  pageQuery,
  pageResponse,
  pageWindow,
  problem,
  requireMergePatch,
} from '@server/kernel/http'
import { parseTmdbMediaKey } from '@shared/media-key'
import { FILM_MATCH_SOURCES, IMPORT_POLICIES } from '@shared/types/subscriptions'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { listConnectorProviders } from '../usecases/connector-auth'
import {
  ConnectorNotFoundError,
  ConnectorPolicyUnsupportedError,
  ConnectorSyncIdempotencyConflictError,
  ConnectorSyncQueueError,
  deleteConnector,
  enqueueConnectorSync,
  getConnectorPlaylistSelection,
  getConnectorSyncJob,
  listConnectorPlaylists,
  listConnectors,
  saveConnectorPlaylistSelection,
  saveDoubanConnector,
  updateConnector,
} from '../usecases/connectors'
import { correctFilmMatch, FilmMatchForbiddenError } from '../usecases/film-matches'
import {
  findMusicProfiles,
  linkMusicProfile,
  MusicProfileNotFoundError,
  MusicProfilesUnsupportedError,
} from '../usecases/music-profiles'
import { TraktNotConfiguredError } from '../usecases/trakt'
import { checkTraktLogin, startTraktLogin } from '../usecases/trakt-login'
import type { SubscriptionsEnv } from './env'

const doubanConnectorSchema = z.object({
  kind: z.literal('douban'),
  profileId: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  requestPolicy: z.enum(IMPORT_POLICIES).optional(),
})

const musicProfileConnectorSchema = z
  .object({
    kind: z
      .string()
      .trim()
      .min(1)
      .refine((kind) => kind !== 'douban'),
    profileId: z.string().trim().min(1).max(200),
  })
  .strict()

const connectorCreateSchema = z.union([doubanConnectorSchema, musicProfileConnectorSchema])

const musicProfileQuerySchema = z.object({
  platform: z.string().trim().min(1),
  q: z.string().trim().min(1).max(200),
})

const connectorPatchSchema = z
  .object({ enabled: z.boolean().optional(), requestPolicy: z.enum(IMPORT_POLICIES).optional() })
  .refine((value) => value.enabled !== undefined || value.requestPolicy !== undefined)

const connectorSyncJobSchema = z.object({
  connectorId: z.string().trim().min(1),
})

const connectorPlaylistsPageQuery = pageQuery({ maxPageSize: 100 })
const playlistSelectionSchema = z.object({
  selectedPlaylistIds: z.array(z.string().uuid()).max(1000),
})

const filmMatchParamsSchema = z.object({
  source: z.enum(FILM_MATCH_SOURCES),
  sourceId: z.string().min(1).max(200),
})
const filmMatchSchema = z
  .object({
    mediaKey: z.union([z.string().refine((value) => parseTmdbMediaKey(value) !== null), z.null()]),
  })
  .strict()
export function registerConnectorRoutes(routes: Hono<SubscriptionsEnv>) {
  routes.get('/connectors/providers', (c) => {
    return c.json(boundedCollection(listConnectorProviders(c.get('deps'))))
  })

  routes.get('/connectors', async (c) => {
    const items = await listConnectors(c.get('deps'), c.get('user').id)
    return c.json(boundedCollection(items))
  })

  routes.get('/connectors/:id', zValidator('param', idParamsSchema), async (c) => {
    const { id } = c.req.valid('param')
    const item = (await listConnectors(c.get('deps'), c.get('user').id)).find((connector) => connector.id === id)
    if (!item) return problem(c, 404, 'not-found', 'Connector not found')
    return c.json(item)
  })

  routes.post('/connectors', zValidator('json', connectorCreateSchema), async (c) => {
    const input = c.req.valid('json')
    try {
      const item =
        input.kind === 'douban'
          ? await saveDoubanConnector(c.get('deps'), c.get('user').id, input as z.infer<typeof doubanConnectorSchema>)
          : await linkMusicProfile(c.get('deps'), c.get('user').id, input)
      c.header('Location', new URL(`/api/connectors/${item.id}`, c.req.url).toString())
      return c.json(item, 201)
    } catch (error) {
      return musicProfileProblem(c, error)
    }
  })

  routes.get('/music-profiles', zValidator('query', musicProfileQuerySchema), async (c) => {
    const { platform, q } = c.req.valid('query')
    try {
      return c.json(boundedCollection(await findMusicProfiles(c.get('deps'), platform, q)))
    } catch (error) {
      return musicProfileProblem(c, error)
    }
  })

  routes.post('/trakt-logins', async (c) => {
    try {
      const login = await startTraktLogin(c.get('deps'), c.env, c.get('user').id)
      c.header('Location', new URL(`/api/trakt-logins/${login.id}`, c.req.url).toString())
      return c.json(login, 201)
    } catch (error) {
      if (error instanceof TraktNotConfiguredError) return problem(c, 503, 'trakt-not-configured', error.message)
      throw error
    }
  })

  routes.get('/trakt-logins/:id', zValidator('param', idParamsSchema), async (c) => {
    try {
      c.header('Cache-Control', 'no-store')
      return c.json(await checkTraktLogin(c.get('deps'), c.env, c.get('user').id, c.req.valid('param').id))
    } catch (error) {
      if (error instanceof TraktNotConfiguredError) return problem(c, 503, 'trakt-not-configured', error.message)
      throw error
    }
  })

  routes.patch(
    '/connectors/:id',
    zValidator('param', idParamsSchema),
    zValidator('json', connectorPatchSchema),
    async (c) => {
      const unsupported = requireMergePatch(c)
      if (unsupported) return unsupported
      try {
        const item = await updateConnector(
          c.get('deps'),
          c.get('user').id,
          c.req.valid('param').id,
          c.req.valid('json'),
        )
        if (!item) return c.json({ error: 'Connector not found.' }, 404)
        return c.json(item)
      } catch (error) {
        if (error instanceof ConnectorPolicyUnsupportedError)
          return problem(c, 422, 'validation-error', 'Only film connectors take a request policy.')
        throw error
      }
    },
  )

  routes.delete('/connectors/:id', zValidator('param', idParamsSchema), async (c) => {
    const { id } = c.req.valid('param')
    const deleted = await deleteConnector(c.get('deps'), c.get('user').id, id)
    if (!deleted) return c.json({ error: 'Connector not found.' }, 404)
    return c.body(null, 204)
  })

  routes.post('/connector-sync-jobs', zValidator('json', connectorSyncJobSchema), async (c) => {
    const key = c.req.header('Idempotency-Key')?.trim()
    if (!key || key.length > 200) return problem(c, 400, 'idempotency-key-required', 'Idempotency-Key is required')
    try {
      const job = await enqueueConnectorSync(c.get('deps'), c.get('user').id, c.req.valid('json').connectorId, key)
      c.header('Location', new URL(`/api/connector-sync-jobs/${job.id}`, c.req.url).toString())
      return c.json(job, 201)
    } catch (error) {
      if (error instanceof ConnectorNotFoundError) return problem(c, 404, 'connector-not-found', 'Connector not found')
      if (error instanceof ConnectorSyncIdempotencyConflictError)
        return problem(c, 409, 'idempotency-conflict', 'Idempotency-Key was reused with different content')
      if (error instanceof ConnectorSyncQueueError)
        return problem(c, 503, 'connector-sync-unavailable', 'Connector synchronization is temporarily unavailable')
      throw error
    }
  })

  routes.get('/connector-sync-jobs/:id', zValidator('param', idParamsSchema), async (c) => {
    const job = await getConnectorSyncJob(c.get('deps'), c.get('user').id, c.req.valid('param').id)
    if (!job) return problem(c, 404, 'connector-sync-job-not-found', 'Connector sync job not found')
    return c.json(job)
  })

  routes.get(
    '/connectors/:id/playlists',
    zValidator('param', idParamsSchema),
    zValidator('query', connectorPlaylistsPageQuery),
    async (c) => {
      const page = c.req.valid('query')
      const result = await listConnectorPlaylists(
        c.get('deps'),
        c.get('user').id,
        c.req.valid('param').id,
        pageWindow(page),
      )
      return pageResponse(c, page, result.items, result.total)
    },
  )

  routes.put(
    '/connectors/:id/playlist-selection',
    zValidator('param', idParamsSchema),
    zValidator('json', playlistSelectionSchema),
    async (c) => {
      const result = await saveConnectorPlaylistSelection(
        c.get('deps'),
        c.get('user').id,
        c.req.valid('param').id,
        c.req.valid('json').selectedPlaylistIds,
      )
      return c.json({
        selectedPlaylistIds: result.selectedPlaylistIds,
        links: {
          self: new URL(`/api/connectors/${c.req.valid('param').id}/playlist-selection`, c.req.url).toString(),
          syncJob: new URL(`/api/connector-sync-jobs/${result.syncJob.id}`, c.req.url).toString(),
        },
      })
    },
  )

  routes.get('/connectors/:id/playlist-selection', zValidator('param', idParamsSchema), async (c) => {
    try {
      const selection = await getConnectorPlaylistSelection(c.get('deps'), c.get('user').id, c.req.valid('param').id)
      return c.json({ ...selection, links: { self: new URL(c.req.url).toString() } })
    } catch (error) {
      if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
      throw error
    }
  })

  routes.put(
    '/film-matches/:source/:sourceId',
    zValidator('param', filmMatchParamsSchema),
    zValidator('json', filmMatchSchema),
    async (c) => {
      try {
        const principal = c.get('principal')
        const { source, sourceId } = c.req.valid('param')
        const { mediaKey } = c.req.valid('json')
        return c.json(
          await correctFilmMatch(
            c.get('deps'),
            { userId: principal.userId, isAdmin: principal.role === 'admin' },
            { source, sourceId },
            mediaKey,
          ),
        )
      } catch (error) {
        if (error instanceof FilmMatchForbiddenError)
          return problem(c, 403, 'forbidden', 'Authorization denied', error.message)
        if (error instanceof UpstreamNotFoundError) return problem(c, 422, 'validation-error', error.message)
        throw error
      }
    },
  )
}

function musicProfileProblem(c: Context<SubscriptionsEnv>, error: unknown) {
  if (error instanceof MusicProfilesUnsupportedError)
    return problem(c, 422, 'music-profiles-unsupported', 'This service has no public profiles to link.')
  if (error instanceof MusicProfileNotFoundError)
    return problem(c, 422, 'music-profile-not-found', 'No profile has this id on the service.')
  throw error
}
