import { zValidator } from '@hono/zod-validator'
import type { Env } from '@server/env'
import { pageRepresentation, problem, requireAdminMiddleware, setPageLinks } from '@server/kernel/http'
import {
  archivedFileError,
  credentialsSecret,
  displayPath,
  type HlsLink,
  openArchivedFile,
  openArchivedFilePart,
  respondWithArchivedFile,
} from '@server/modules/storage'
import { MEDIA_FILE_MEDIA_TYPES, type MediaFile } from '@shared/types/library'
import { PLAYBACK_ROUTES } from '@shared/types/storage'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { MediaFileRecord } from '../ports'
import { openIndexedFile, openPlaybackSample } from '../usecases/library-files'
import { issuePlayAddress } from '../usecases/play-addresses'
import { removeLibraryFileWithStoredObject } from '../usecases/remove-library-file'
import { InvalidStremioTicketError, verifyStremioTicket } from '../usecases/stremio-ticket'
import type { LibraryEnv } from './env'
import { libraryFileId } from './schemas'

const fileParamsSchema = z.object({ fileId: libraryFileId })
const sampleParamsSchema = z.object({ storageId: z.string().uuid() })
const sampleQuerySchema = z.object({ route: z.enum(PLAYBACK_ROUTES) }).strict()
const deleteQuerySchema = z
  .object({
    storedObject: z.enum(['keep', 'delete']).default('keep'),
  })
  .strict()
const listQuerySchema = z
  .object({
    tmdbId: z.coerce.number().int().positive().optional(),
    mediaType: z.enum(MEDIA_FILE_MEDIA_TYPES).optional(),
    imdbId: z
      .string()
      .regex(/^tt\d{1,10}$/u)
      .optional(),
    seasonNumber: z.coerce.number().int().min(0).max(1000).optional(),
    episodeNumber: z.coerce.number().int().min(0).max(10000).optional(),
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.tmdbId !== undefined && value.mediaType === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mediaType'],
        message: 'mediaType is required with tmdbId, since films and series have separate TMDB ids.',
      })
    }
  })

export function registerMediaFileRoutes(routes: Hono<LibraryEnv>) {
  routes.get('/media-files', requireAdminMiddleware, zValidator('query', listQuerySchema), async (c) => {
    const query = c.req.valid('query')
    const result = await c.get('deps').mediaFilesRepo.list(query)
    setPageLinks(c, query, result.total)
    return c.json(pageRepresentation(result.items.map(representation), query.page, query.pageSize, result.total))
  })

  routes.delete('/media-files/:fileId', requireAdminMiddleware, zValidator('query', deleteQuerySchema), async (c) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'File not found')
    await removeLibraryFileWithStoredObject(
      c.get('deps'),
      credentialsSecret(c),
      params.data.fileId,
      c.req.valid('query').storedObject,
    )
    return c.body(null, 204)
  })

  const stream = async (c: Context<LibraryEnv>, path?: readonly number[]) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'File not found')
    const fileId = params.data.fileId
    try {
      const opened = await openIndexedFile(c.get('deps'), credentialsSecret(c), {
        fileId,
        path,
        range: c.req.header('Range'),
        method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
        hls: hlsLink(`/api/media-files/${fileId}/stream`),
      })
      return respondWithArchivedFile(c, opened)
    } catch (error) {
      return archivedFileError(c, error)
    }
  }
  routes.get('/media-files/:fileId/stream', (c) => stream(c))
  routes.get('/media-files/:fileId/stream/hls/:part', async (c) => {
    const path = hlsPath(c.req.param('part'))
    return path ? stream(c, path) : problem(c, 404, 'not-found', 'File not found')
  })

  routes.get(
    '/storages/:storageId/playback-sample',
    requireAdminMiddleware,
    zValidator('query', sampleQuerySchema),
    async (c) => {
      const params = sampleParamsSchema.safeParse(c.req.param())
      if (!params.success) return problem(c, 404, 'not-found', 'Storage not found')
      try {
        const sample = await openPlaybackSample(c.get('deps'), credentialsSecret(c), {
          storageId: params.data.storageId,
          route: c.req.valid('query').route,
        })
        return respondWithArchivedFile(c, sample)
      } catch (error) {
        return archivedFileError(c, error)
      }
    },
  )

  routes.post('/media-files/:fileId/play-addresses', async (c) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'File not found')
    const address = await issuePlayAddress(c.get('deps'), playTicketSecret(c), {
      userId: c.get('principal').userId,
      fileId: params.data.fileId,
      playBase: `${new URL(c.req.url).origin}/api/play-addresses`,
    })
    c.header('Cache-Control', 'private, no-store')
    c.header('Location', address.url)
    return c.json(address, 201)
  })
}

export function registerPublicPlayRoutes(routes: Hono<LibraryEnv>) {
  const play = async (c: Context<LibraryEnv>, path?: readonly number[]) => {
    const token = c.req.param('ticket') ?? ''
    let ticket: Awaited<ReturnType<typeof verifyStremioTicket>>
    try {
      ticket = await verifyStremioTicket(playTicketSecret(c), token)
      if (ticket.kind !== 'play') throw new InvalidStremioTicketError()
    } catch (error) {
      if (error instanceof InvalidStremioTicketError) return problem(c, 404, 'not-found', error.message)
      throw error
    }
    try {
      const opening = {
        storageId: ticket.storageId,
        objectKey: ticket.objectKey,
        range: c.req.header('Range'),
        method: c.req.method === 'HEAD' ? ('HEAD' as const) : ('GET' as const),
        hls: hlsLink(`/api/play-addresses/${token}`),
      }
      const opened = path
        ? await openArchivedFilePart(c.get('deps'), credentialsSecret(c), { ...opening, path })
        : await openArchivedFile(c.get('deps'), credentialsSecret(c), opening)
      return respondWithArchivedFile(c, opened)
    } catch (error) {
      return archivedFileError(c, error)
    }
  }
  routes.get('/play-addresses/:ticket', (c) => play(c))
  routes.get('/play-addresses/:ticket/:fileName', (c) => play(c))
  routes.get('/play-addresses/:ticket/hls/:part', async (c) => {
    const path = hlsPath(c.req.param('part'))
    return path ? play(c, path) : problem(c, 404, 'not-found', 'Play address not found')
  })
}

function hlsLink(base: string): HlsLink {
  return (path) => `${base}/hls/${path.join('.')}`
}

function hlsPath(part: string): number[] | null {
  return /^\d{1,6}(?:\.\d{1,6}){0,3}$/.test(part) ? part.split('.').map(Number) : null
}

export function playTicketSecret(c: { env: Env }): string {
  return c.env.downloadResourceRefSecret
}

function representation(record: MediaFileRecord): MediaFile {
  return {
    id: record.id,
    tmdbId: record.tmdbId,
    imdbId: record.imdbId,
    mediaType: record.mediaType,
    seasonNumber: record.seasonNumber,
    episodeNumber: record.episodeNumber,
    storageId: record.storageId,
    objectKey: displayPath(record.objectKey),
    fileName: record.fileName,
    sizeBytes: record.sizeBytes,
    quality: record.quality,
    createdAt: new Date(record.createdAt).toISOString(),
  }
}
