import {
  DownloadManagementUnsupportedError,
  DownloadNotTerminalError,
  IdempotencyConflictError,
  ResourceConflictError,
  ResourceNotFoundError,
  ResourceUpstreamError,
  StaleWriteError,
} from '@server/kernel/errors'
import { isAdministrator, problem, setPageLinks } from '@server/kernel/http'
import { titleCards } from '@server/modules/library'
import { DOWNLOAD_STATUSES } from '@shared/downloads'
import { parseTmdbMediaKey } from '@shared/media-key'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { type DownloadRecord, RequestRefusedDownloadError } from '../ports'
import { InvalidDownloadResourceRefError } from '../usecases/download-resource-ref'
import {
  cancelDownload,
  createDownload,
  deleteDownload,
  getDownload,
  listDownloads,
  managingUserId,
  pausable,
  resumeDownload,
  retryDownload,
  suspendDownload,
} from '../usecases/downloads'
import { isLocalDownloadId, readLocalDownloadTicket } from '../usecases/local-download-ticket'
import { localDownloadSecret, prepareLocalDownload } from '../usecases/local-downloads'
import { MusicDownloadError } from '../usecases/music-downloads'
import type { AcquisitionEnv } from './env'
import { localDownloadError, localDownloadRepresentation } from './local-downloads'
import { musicDownloadProblem } from './music-downloads'

const retryBodySchema = z.object({ downloaderId: z.string().uuid().optional() })

const createSchema = z
  .object({
    resourceRef: z.string().trim().min(1).max(8_000),
    downloaderId: z.string().uuid().optional(),
    storageId: z.string().uuid().optional(),
  })
  .strict()
const listSchema = z.object({
  status: z.enum(DOWNLOAD_STATUSES).optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  include: z.literal('media').optional(),
  language: z.string().trim().min(2).optional(),
})

export function registerDownloadRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/downloads', async (c) => {
    const parsed = listSchema.safeParse(c.req.query())
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')
    const { include, language: _language, ...pagination } = parsed.data
    const userId = c.get('principal').userId
    const deps = c.get('deps')
    const result = await listDownloads(deps, userId, pagination)
    const titles =
      include === 'media'
        ? result.items.flatMap((item) => {
            const title = parseTmdbMediaKey(item.resourceKey)
            return title ? [title] : []
          })
        : []
    const cards = await titleCards(deps, titles)
    setPageLinks(c, parsed.data, result.total)
    return c.json({
      items: await Promise.all(
        result.items.map(async (item) => {
          const media = cards.get(item.resourceKey)
          return { ...(await representation(c, item)), ...(media && { media }) }
        }),
      ),
      pagination: {
        ...pagination,
        totalItems: result.total,
        totalPages: Math.ceil(result.total / parsed.data.pageSize),
      },
    })
  })

  routes.post('/downloads', async (c) => {
    const parsed = createSchema.safeParse(await safeJson(c))
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')
    if (parsed.data.downloaderId === undefined && parsed.data.storageId === undefined) {
      try {
        const source = await prepareLocalDownload(
          c.get('deps'),
          c.env,
          c.get('principal').userId,
          parsed.data.resourceRef,
        )
        const result = localDownloadRepresentation(c.req.url, source)
        c.header('Cache-Control', 'private, no-store')
        c.header('Location', result.links.self)
        return c.json(result, 201)
      } catch (error) {
        return localDownloadError(c, error)
      }
    }
    const key = c.req.header('Idempotency-Key')?.trim()
    if (!key || key.length > 200)
      return problem(c, 400, 'idempotency-key-required', 'Idempotency-Key is required for remote downloads')
    try {
      const principal = c.get('principal')
      const actor = { userId: principal.userId, isAdmin: principal.role === 'admin' }
      const item = await createDownload(c.get('deps'), c.env, actor, key, {
        ...parsed.data,
      })
      return createdDownload(c, item)
    } catch (error) {
      return resourceError(c, error)
    }
  })

  routes.get('/downloads/:id', async (c) => {
    if (isLocalDownloadId(c.req.param('id'))) {
      try {
        const source = await readLocalDownloadTicket(localDownloadSecret(c.env), c.req.param('id'))
        if (source.userId !== c.get('principal').userId) return problem(c, 404, 'not-found', 'Download not found')
        c.header('Cache-Control', 'private, no-store')
        return c.json(localDownloadRepresentation(c.req.url, { id: c.req.param('id'), ...source }))
      } catch (error) {
        return localDownloadError(c, error)
      }
    }
    const item = await getDownload(c.get('deps'), c.get('principal').userId, c.req.param('id'))
    if (!item) return problem(c, 404, 'not-found', 'Download not found')
    c.header('ETag', `"download-${item.id}-${item.updatedAt}"`)
    c.header('Cache-Control', 'no-transform')
    return c.json(await representation(c, item))
  })

  routes.delete('/downloads/:id', async (c) => {
    try {
      await deleteDownload(c.get('deps'), await managedAs(c), c.req.param('id'))
      return c.body(null, 204)
    } catch (error) {
      return resourceError(c, error)
    }
  })

  routes.get('/downloads/:id/suspension', async (c) => {
    const item = await getDownload(c.get('deps'), await managedAs(c), c.req.param('id'))
    if (!item) return problem(c, 404, 'not-found', 'Download not found')
    if (!item.suspensionCreatedAt) return problem(c, 404, 'not-found', 'Download suspension not found')
    return c.json(suspensionRepresentation(c, item))
  })

  routes.put('/downloads/:id/suspension', async (c) => {
    try {
      const userId = await managedAs(c)
      const existing = await getDownload(c.get('deps'), userId, c.req.param('id'))
      const item = await suspendDownload(c.get('deps'), userId, c.req.param('id'))
      c.header('Location', `${requestOrigin(c)}/api/downloads/${item.id}/suspension`)
      return existing?.suspensionCreatedAt
        ? c.json(suspensionRepresentation(c, item), 200)
        : c.json(suspensionRepresentation(c, item), 201)
    } catch (error) {
      return resourceError(c, error)
    }
  })

  routes.delete('/downloads/:id/suspension', async (c) => {
    try {
      await resumeDownload(c.get('deps'), c.env, await managedAs(c), c.req.param('id'))
      return c.body(null, 204)
    } catch (error) {
      return resourceError(c, error)
    }
  })

  routes.post('/downloads/:id/retries', async (c) => {
    try {
      const raw = await c.req.text()
      let json: unknown = {}
      try {
        if (raw.trim()) json = JSON.parse(raw)
      } catch {
        return problem(c, 400, 'malformed-request', 'The request body is not valid JSON')
      }
      const body = retryBodySchema.safeParse(json)
      if (!body.success) return problem(c, 422, 'validation-error', 'Request validation failed')
      const item = await retryDownload(c.get('deps'), c.env, await managedAs(c), c.req.param('id'), body.data)
      c.header('Location', `${requestOrigin(c)}/api/downloads/${item.id}`)
      return c.json(await representation(c, item), 201)
    } catch (error) {
      return resourceError(c, error)
    }
  })

  routes.get('/downloads/:id/cancellation', async (c) => {
    const item = await getDownload(c.get('deps'), c.get('principal').userId, c.req.param('id'))
    if (!item) return problem(c, 404, 'not-found', 'Download not found')
    if (!item.cancellationCreatedAt) return problem(c, 404, 'not-found', 'Download cancellation not found')
    return c.json(cancellationRepresentation(c, item))
  })

  routes.put('/downloads/:id/cancellation', async (c) => {
    try {
      const userId = await managedAs(c)
      const existing = await getDownload(c.get('deps'), userId, c.req.param('id'))
      const item = await cancelDownload(c.get('deps'), userId, c.req.param('id'))
      c.header('Location', `${requestOrigin(c)}/api/downloads/${item.id}/cancellation`)
      return existing?.cancellationCreatedAt
        ? c.json(cancellationRepresentation(c, item), 200)
        : c.json(cancellationRepresentation(c, item), 201)
    } catch (error) {
      return resourceError(c, error)
    }
  })
}

function managedAs(c: Context<AcquisitionEnv>): Promise<string> {
  return managingUserId(
    c.get('deps'),
    { userId: c.get('principal').userId, isAdmin: isAdministrator(c) },
    c.req.param('id') ?? '',
  )
}

async function representation(c: Context<AcquisitionEnv>, item: DownloadRecord) {
  const base = `${requestOrigin(c)}/api`
  const downloader = await c.get('deps').downloadersRepo.get(item.downloaderId)
  const submissionRecoverySupported = downloader
    ? c.get('deps').downloaderGateways[downloader.kind].supportsIdempotentSubmission === true
    : false
  return {
    id: item.id,
    resourceRef: item.resourceRef,
    resourceKind: item.resourceKind === 'release' ? 'torrent' : item.resourceKind,
    resourceKey: item.resourceKey,
    downloaderId: item.downloaderId,
    downloaderName: downloader?.description ?? downloader?.kind ?? item.downloaderId,
    downloaderKind: downloader?.kind ?? null,
    storageId: item.storageId,
    infoHash: item.infoHash,
    managementSupported: pausable(item, downloader?.kind) || item.status === 'paused',
    monitoringSupported: false,
    submissionRecoverySupported,
    pollingRequired:
      ['queued', 'submitting', 'pausing', 'resuming'].includes(item.status) ||
      (item.status === 'submissionUnknown' && submissionRecoverySupported),
    sourceType: item.spec.sourceType,
    name: item.spec.title ?? item.resourceKey,
    targetFolder: item.spec.targetFolder ?? '',
    category: item.spec.category ?? null,
    tags: item.spec.tags ?? [],
    status: item.status,
    ...(item.status === 'queued' && item.queueReason ? { queueReason: item.queueReason } : {}),
    stage: item.stage,
    progress: {
      downloadedBytes: item.downloadedBytes,
      storageUploadedBytes: item.storageUploadedBytes,
      totalBytes: item.totalBytes,
      downloadBps: item.downloadBps,
      storageUploadBps: item.storageUploadBps,
    },
    result:
      item.status === 'completed'
        ? {
            objectId: item.resultObjectId,
            name:
              item.resultName && !/^https?:\/\//i.test(item.resultName)
                ? item.resultName
                : (item.spec.title ?? item.resourceKey),
            targetFolder: item.resultTargetFolder,
          }
        : null,
    error: item.error
      ? item.status === 'submissionUnknown'
        ? 'The submission result is not confirmed. Check the remote client before creating another task.'
        : publicDownloadError(item.error)
      : null,
    leftOutFiles: item.leftOutFiles,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    completedAt: item.completedAt,
    links: {
      self: `${base}/downloads/${item.id}`,
      downloader: `${base}/downloaders/${item.downloaderId}`,
    },
  }
}

export function publicDownloadError(error: string): string {
  const redacted = error
    .replace(/magnet:\?\S+/giu, '<magnet>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, '<url>')
    .trim()
  return redacted.length > 300 ? `${redacted.slice(0, 299)}…` : redacted
}

function requestOrigin(c: Context<AcquisitionEnv>): string {
  try {
    return new URL(c.req.url).origin
  } catch {
    return `https://${c.req.header('host') ?? 'localhost'}`
  }
}

function suspensionRepresentation(c: Context<AcquisitionEnv>, item: DownloadRecord) {
  return {
    downloadId: item.id,
    createdAt: item.suspensionCreatedAt,
    links: { self: `${requestOrigin(c)}/api/downloads/${item.id}/suspension` },
  }
}

function cancellationRepresentation(c: Context<AcquisitionEnv>, item: DownloadRecord) {
  return {
    downloadId: item.id,
    createdAt: item.cancellationCreatedAt,
    links: { self: `${requestOrigin(c)}/api/downloads/${item.id}/cancellation` },
  }
}

export async function createdDownload(c: Context, item: DownloadRecord): Promise<Response> {
  const context = c as Context<AcquisitionEnv>
  context.header('Location', `${requestOrigin(context)}/api/downloads/${item.id}`)
  context.header('ETag', `"download-${item.id}-${item.updatedAt}"`)
  context.header('Cache-Control', 'no-transform')
  return context.json(await representation(context, item), 201)
}

export function downloadProblem(c: Context, error: unknown): Response {
  return resourceError(c as Context<AcquisitionEnv>, error)
}

function resourceError(c: Context<AcquisitionEnv>, error: unknown): Response {
  if (error instanceof MusicDownloadError) return musicDownloadProblem(c, error)
  if (error instanceof InvalidDownloadResourceRefError)
    return problem(c, 422, 'invalid-resource-ref', 'The download resource reference is invalid', error.message)
  if (error instanceof IdempotencyConflictError)
    return problem(c, 409, 'idempotency-conflict', 'Idempotency-Key was reused with different content')
  if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
  if (error instanceof RequestRefusedDownloadError) return requestRefusal(c, error)
  if (error instanceof StaleWriteError)
    return problem(c, 412, 'precondition-failed', 'The Download changed after it was read')
  if (error instanceof DownloadManagementUnsupportedError)
    return problem(c, 409, 'download-management-unsupported', error.message)
  if (error instanceof DownloadNotTerminalError) return problem(c, 409, 'download-not-terminal', error.message)
  if (error instanceof ResourceConflictError) {
    return problem(c, 409, 'download-conflict', error.message)
  }
  if (error instanceof ResourceUpstreamError)
    return problem(c, 502, 'downloader-unavailable', 'The downloader is unavailable')
  throw error
}

function requestRefusal(c: Context<AcquisitionEnv>, error: RequestRefusedDownloadError): Response {
  if (error.refusal === 'forbidden') return problem(c, 403, 'forbidden', 'Authorization denied', error.message)
  if (error.refusal === 'season-mismatch')
    return problem(c, 409, 'request-season-mismatch', 'The release is not for the requested season', error.message)
  return problem(c, 409, 'request-not-fulfillable', 'The request cannot be fulfilled', error.message)
}

async function safeJson(c: Context<AcquisitionEnv>): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    return null
  }
}
