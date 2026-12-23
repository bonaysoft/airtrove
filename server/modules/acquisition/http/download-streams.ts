import type { Env } from '@server/env'
import { boundedCollection, isAdministrator, problem, type RequestEnv } from '@server/kernel/http'
import { archivedFileError, respondWithArchivedFile } from '@server/modules/storage'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { Viewer } from '../domain/availability'
import { NoDownloaderSetUpError } from '../ports'
import {
  type DownloadStream,
  DownloadStreamError,
  listStreamableFiles,
  openDownloadStream,
  storeStreamPiece,
} from '../usecases/download-streams'
import { UploadTokenScopeMismatchError } from '../usecases/download-upload-token'
import { authenticateUploadToken } from './download-uploads'
import type { AcquisitionEnv } from './env'

const pieceParamsSchema = z.object({
  downloadId: z.string().uuid(),
  piece: z.coerce.number().int().min(0),
})
const downloadParamsSchema = z.object({ downloadId: z.string().uuid() })
const fileParamsSchema = z.object({
  downloadId: z.string().uuid(),
  fileIdx: z.coerce.number().int().min(0),
})

export function registerStreamPieceRoutes(routes: Hono<AcquisitionEnv>) {
  routes.put('/downloads/:downloadId/stream-pieces/:piece', async (c) => {
    const params = pieceParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid path parameters')
    const auth = await authenticateUploadToken(c)
    if (auth instanceof Response) return auth
    const length = Number(c.req.header('Content-Length'))
    const body = c.req.raw.body
    if (!Number.isInteger(length) || length <= 0 || !body) {
      return problem(c, 411, 'length-required', 'A piece is sent with its Content-Length')
    }
    try {
      await storeStreamPiece(c.get('deps'), auth, { ...params.data, length, body })
      return c.body(null, 204)
    } catch (error) {
      return streamError(c, error)
    }
  })
}

export function registerDownloadStreamRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/downloads/:downloadId/files', async (c) => {
    const params = downloadParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'Download not found')
    try {
      const items = await listStreamableFiles(c.get('deps'), viewer(c), params.data.downloadId)
      const base = `${new URL(c.req.url).origin}/api/downloads/${params.data.downloadId}/files`
      c.header('Cache-Control', 'private, no-store')
      return c.json(
        boundedCollection(items.map((file) => ({ ...file, links: { stream: `${base}/${file.fileIdx}/stream` } }))),
      )
    } catch (error) {
      return streamError(c, error)
    }
  })

  routes.get('/downloads/:downloadId/files/:fileIdx/stream', async (c) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'File not found')
    try {
      const stream = await openDownloadStream(c.get('deps'), credentialsSecret(c), {
        viewer: viewer(c),
        ...params.data,
        range: c.req.header('Range'),
        method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
      })
      return respondWithStream(c, stream)
    } catch (error) {
      return streamError(c, error)
    }
  })
}

export function respondWithStream<E extends RequestEnv>(c: Context<E>, stream: DownloadStream): Response {
  if (stream.kind !== 'bytes') return respondWithArchivedFile(c, stream)
  c.executionCtx.waitUntil(stream.done)
  const headers: Record<string, string> = {
    'Content-Type': stream.contentType,
    'Content-Length': String(stream.range.end - stream.range.start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  }
  if (stream.partial) headers['Content-Range'] = `bytes ${stream.range.start}-${stream.range.end}/${stream.size}`
  return c.body(stream.body, stream.partial ? 206 : 200, headers)
}

export function streamError<E extends RequestEnv>(c: Context<E>, error: unknown): Response {
  if (error instanceof DownloadStreamError) {
    switch (error.reason) {
      case 'range-not-satisfiable':
        c.header('Content-Range', `bytes */${error.size ?? 0}`)
        return problem(c, 416, 'range-not-satisfiable', 'The range is outside the file')
      case 'file-not-found':
        return problem(c, 404, 'not-found', error.message)
      case 'piece-timeout':
        return problem(c, 504, 'stream-timeout', 'The download did not deliver this part in time', error.message)
      case 'agent-offline':
        return problem(c, 503, 'downloader-offline', 'The downloader is offline', error.message)
      case 'invalid-piece':
        return problem(c, 422, 'invalid-piece', 'The piece does not fit the torrent', error.message)
      case 'link-unsupported':
        return problem(c, 409, 'stream-link-unsupported', 'The storage cannot be played from', error.message)
      case 'not-ready':
        return problem(c, 425, 'stream-not-ready', 'The download has not reported its pieces yet', error.message)
      case 'not-streamable':
        return problem(c, 409, 'not-streamable', 'The download cannot be played now', error.message)
      case 'quota-exceeded':
        return problem(c, 429, 'quota-exceeded', 'Download quota reached', error.message)
    }
  }
  if (error instanceof NoDownloaderSetUpError)
    return problem(c, 409, 'downloader-not-set-up', 'No downloader is set up', error.message)
  if (error instanceof UploadTokenScopeMismatchError) return problem(c, 403, 'forbidden', error.message)
  return archivedFileError(c, error)
}

export function viewer<E extends RequestEnv>(c: Context<E>): Viewer {
  return { userId: c.get('principal').userId, isAdmin: isAdministrator(c) }
}

export function credentialsSecret(c: { env: Env }): string {
  const secret = c.env.connectorCredentialsSecret?.trim()
  if (!secret || secret.length < 32) throw new Error('The connector credentials secret must be at least 32 characters.')
  return secret
}
