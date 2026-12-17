import { zValidator } from '@hono/zod-validator'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { pageRepresentation, problem, type RequestEnv, setPageLinks } from '@server/kernel/http'
import { cancelDownloadsOfRequest, IndexerNotConfiguredError, IndexerSearchError } from '@server/modules/acquisition'
import { BookProviderError, MusicProviderError } from '@server/modules/metadata'
import { BOOK_FORMATS } from '@shared/types/library'
import {
  REQUEST_LIST_GROUPS,
  REQUEST_STATUSES,
  type RequestAlreadyOpenProblem,
  type RequestQuotaProblem,
} from '@shared/types/requests'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { RequestRecord } from '../ports'
import { requestPlaylist } from '../usecases/playlist-requests'
import { retryFulfilment, scheduleFulfilment } from '../usecases/request-fulfilment'
import { requestItem } from '../usecases/request-items'
import {
  approveRequest,
  cancelRequest,
  getOwnRequestPolicy,
  getRequest,
  listRequests,
  type RequestActor,
  RequestAlreadyOpenError,
  RequestForbiddenError,
  RequestItemInvalidError,
  RequestQuotaExceededError,
  RequestStateConflictError,
  rejectRequest,
  requestStage,
  withdrawRequest,
} from '../usecases/requests'
import type { RequestsEnv } from './env'

const requestParamsSchema = z.object({ requestId: z.string().uuid() })
const listQuerySchema = z
  .object({
    status: z.enum(REQUEST_STATUSES).optional(),
    group: z.enum(REQUEST_LIST_GROUPS).optional(),
    requestedByUserId: z.string().trim().min(1).max(200).optional(),
    include: z.literal('download').optional(),
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
const createSchema = z
  .object({
    mediaKey: z.string().trim().min(1).max(300),
    seasonNumber: z.number().int().min(0).max(1000).optional(),
    bookFormat: z.enum(BOOK_FORMATS).optional(),
  })
  .strict()
const rejectionSchema = z.object({ reason: z.string().trim().max(500).optional() }).strict()
const includeSchema = z.object({ include: z.literal('download').optional() }).strict()

export function registerRequestRoutes(routes: Hono<RequestsEnv>) {
  routes.get('/request-policy', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getOwnRequestPolicy(c.get('deps'), actor(c), Date.now()))
  })

  routes.get('/requests', zValidator('query', listQuerySchema), async (c) => {
    const { include, ...input } = c.req.valid('query')
    try {
      const result = await listRequests(c.get('deps'), actor(c), input)
      setPageLinks(c, input, result.total)
      return c.json(
        pageRepresentation(
          result.items.map((item) => requestRepresentation(c, item, include === 'download')),
          input.page,
          input.pageSize,
          result.total,
        ),
      )
    } catch (error) {
      return requestError(c, error)
    }
  })

  routes.post('/requests', zValidator('json', createSchema), async (c) => {
    try {
      const item = await requestItem(c.get('deps'), actor(c), c.req.valid('json'))
      c.header('Location', requestHref(c, item.id))
      return c.json(requestRepresentation(c, item, false), 201)
    } catch (error) {
      return requestError(c, error)
    }
  })

  routes.post(
    '/playlists/:playlistId/requests',
    zValidator('param', z.object({ playlistId: z.string().trim().min(1).max(200) })),
    async (c) => {
      try {
        return c.json(await requestPlaylist(c.get('deps'), actor(c), c.req.valid('param').playlistId))
      } catch (error) {
        return requestError(c, error)
      }
    },
  )

  routes.get(
    '/requests/:requestId',
    zValidator('param', requestParamsSchema),
    zValidator('query', includeSchema),
    async (c) => {
      try {
        const item = await getRequest(c.get('deps'), actor(c), c.req.valid('param').requestId)
        return c.json(requestRepresentation(c, item, c.req.valid('query').include === 'download'))
      } catch (error) {
        return requestError(c, error)
      }
    },
  )

  routes.delete('/requests/:requestId', zValidator('param', requestParamsSchema), async (c) => {
    try {
      await withdrawRequest(c.get('deps'), actor(c), c.req.valid('param').requestId)
      return c.body(null, 204)
    } catch (error) {
      return requestError(c, error)
    }
  })

  routes.put('/requests/:requestId/approval', zValidator('param', requestParamsSchema), async (c) => {
    try {
      const item = await approveRequest(c.get('deps'), actor(c), c.req.valid('param').requestId)
      if (!item.downloadId) await scheduleFulfilment(c.get('deps'), c.env, item.id, item.sourceTrackId !== undefined)
      return c.json(requestRepresentation(c, item, false))
    } catch (error) {
      return requestError(c, error)
    }
  })

  routes.put(
    '/requests/:requestId/rejection',
    zValidator('param', requestParamsSchema),
    zValidator('json', rejectionSchema),
    async (c) => {
      try {
        const reason = c.req.valid('json').reason || null
        const item = await rejectRequest(c.get('deps'), actor(c), c.req.valid('param').requestId, reason)
        return c.json(requestRepresentation(c, item, false))
      } catch (error) {
        return requestError(c, error)
      }
    },
  )

  routes.put('/requests/:requestId/cancellation', zValidator('param', requestParamsSchema), async (c) => {
    try {
      const deps = c.get('deps')
      await cancelRequest(deps, actor(c), c.req.valid('param').requestId, (requestId) =>
        cancelDownloadsOfRequest(deps, requestId),
      )
      return c.body(null, 204)
    } catch (error) {
      return requestError(c, error)
    }
  })

  routes.delete('/requests/:requestId/fulfilment', zValidator('param', requestParamsSchema), async (c) => {
    try {
      await retryFulfilment(c.get('deps'), c.env, actor(c), c.req.valid('param').requestId)
      return c.body(null, 204)
    } catch (error) {
      return requestError(c, error)
    }
  })
}

export function actor(c: Context<RequestsEnv>): RequestActor {
  const principal = c.get('principal')
  return { userId: principal.userId, isAdmin: principal.role === 'admin' }
}

function requestOrigin<E extends RequestEnv>(c: Context<E>): string {
  try {
    return new URL(c.req.url).origin
  } catch {
    return ''
  }
}

function requestHref<E extends RequestEnv>(c: Context<E>, id: string) {
  return `${requestOrigin(c)}/api/requests/${id}`
}

export function requestRepresentation<E extends RequestEnv>(
  c: Context<E>,
  item: RequestRecord,
  includeDownload: boolean,
) {
  const self = requestHref(c, item.id)
  return {
    id: item.id,
    mediaKey: item.mediaKey,
    kind: item.kind,
    seasonNumber: item.seasonNumber,
    bookFormat: item.bookFormat,
    title: item.display.title,
    year: item.display.year,
    imageUrl: item.display.imageUrl,
    status: item.status,
    stage: requestStage(item),
    rejectionReason: item.rejectionReason,
    requester: { id: item.requestedByUserId, name: item.requesterName },
    ...(includeDownload ? { download: item.download } : {}),
    subscriptionId: item.subscriptionId,
    fulfilmentMessage: item.fulfilmentMessage,
    fulfilmentDetail: item.fulfilmentDetail,
    nextSearchAt: item.nextSearchAt === null ? null : new Date(item.nextSearchAt).toISOString(),
    nextAirDate: item.nextAirDate,
    ...(c.get('principal').role === 'admin'
      ? { release: item.release ? { title: item.release.title, grade: item.release.grade } : null }
      : {}),
    createdAt: new Date(item.createdAt).toISOString(),
    updatedAt: new Date(item.updatedAt).toISOString(),
    links: {
      self,
      approval: `${self}/approval`,
      rejection: `${self}/rejection`,
      ...(item.downloadId ? { download: `${requestOrigin(c)}/api/downloads/${item.downloadId}` } : {}),
    },
  }
}

export function requestError(c: Context<RequestsEnv>, error: unknown): Response {
  if (error instanceof RequestItemInvalidError) {
    return problem(c, 422, 'request-item-invalid', 'The item cannot be requested', error.message)
  }
  if (error instanceof RequestAlreadyOpenError) {
    const extensions: RequestAlreadyOpenProblem = { openRequestId: error.openRequestId }
    return problem(c, 409, 'request-already-open', 'The item already has an open request', error.message, extensions)
  }
  if (error instanceof RequestStateConflictError) {
    return problem(c, 409, 'request-state-conflict', 'The request is not in a state that allows this', error.message)
  }
  if (error instanceof RequestQuotaExceededError) {
    if (error.retryAt) c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
    const extensions: RequestQuotaProblem = {
      kind: error.kind,
      limit: error.limit,
      retryAt: error.retryAt ? new Date(error.retryAt).toISOString() : null,
    }
    return problem(c, 429, 'request-quota-exceeded', 'The weekly request quota is used up', error.message, extensions)
  }
  if (error instanceof RequestForbiddenError) return problem(c, 403, 'forbidden', 'Authorization denied', error.message)
  if (error instanceof IndexerNotConfiguredError) {
    return problem(c, 409, 'indexer-not-configured', 'No indexer is enabled', error.message)
  }
  if (error instanceof IndexerSearchError) {
    return problem(c, 502, 'indexer-search-failed', 'The indexers could not be searched', error.message)
  }
  if (error instanceof ResourceConflictError) {
    return problem(c, 409, 'request-state-conflict', 'The request is not in a state that allows this', error.message)
  }
  if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', 'Resource not found', error.message)
  if (error instanceof BookProviderError || error instanceof MusicProviderError) {
    if (error.code === 'provider-unavailable') {
      return problem(
        c,
        502,
        'request-source-off',
        'The metadata source is turned off',
        'The source for this item is turned off. Turn it on in Settings › Metadata.',
      )
    }
    if (error.status === 404) {
      return problem(c, 404, 'request-item-unknown', 'The item is not known to its source', error.message)
    }
    return problem(
      c,
      502,
      'upstream-unavailable',
      'The metadata service is unavailable',
      'Could not read details right now; try again shortly.',
    )
  }
  throw error
}
