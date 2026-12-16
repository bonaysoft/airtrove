import { ResourceConflictError } from '@server/kernel/errors'
import { problem } from '@server/kernel/http'
import { sanitizeDownloadPathComponent } from '@shared/download-metadata'
import type { DownloadSourceType, LocalDownload } from '@shared/types/acquisition'
import type { Context, Hono } from 'hono'
import { InvalidDownloadResourceRefError } from '../usecases/download-resource-ref'
import { InvalidLocalDownloadTicketError, readLocalDownloadTicket } from '../usecases/local-download-ticket'
import { LocalDownloadUnavailableError, localDownloadSecret } from '../usecases/local-downloads'
import type { AcquisitionEnv } from './env'

export function registerPublicLocalDownloadRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/downloads/:id/content', async (c) => {
    try {
      const source = await readLocalDownloadTicket(localDownloadSecret(c.env), c.req.param('id'))
      if (source.sourceType === 'magnet') return problem(c, 404, 'not-found', 'This source has no file content')
      if (source.sourceType === 'http') {
        const file = await c.get('deps').downloadSourceContent.file(source.uri)
        const filename = file.filename ? sanitizeDownloadPathComponent(file.filename, source.filename, 180) : null
        const headers = fileHeaders(filename ?? source.filename, file.contentType ?? 'application/octet-stream')
        if (file.contentLength !== null) headers.set('Content-Length', String(file.contentLength))
        return new Response(file.body, { headers })
      }
      const bytes = await c.get('deps').downloadSourceContent.torrent(source.uri)
      const headers = fileHeaders(source.filename, 'application/x-bittorrent')
      headers.set('Content-Length', String(bytes.byteLength))
      return new Response(bytes, { headers })
    } catch (error) {
      return localDownloadError(c, error)
    }
  })
}

export function localDownloadRepresentation(
  requestUrl: string,
  source: {
    id: string
    sourceType: DownloadSourceType
    uri: string
    filename: string
    expiresAt: string
    mediaType?: string
  },
): LocalDownload {
  const self = new URL(`/api/downloads/${encodeURIComponent(source.id)}`, requestUrl).toString()
  return {
    id: source.id,
    ...(source.sourceType === 'magnet'
      ? { kind: 'magnet' as const, href: source.uri }
      : {
          kind: 'file' as const,
          href: `${self}/content`,
          filename: source.filename,
          mediaType:
            source.sourceType === 'torrent_url'
              ? 'application/x-bittorrent'
              : (source.mediaType ?? 'application/octet-stream'),
        }),
    expiresAt: source.expiresAt,
    links: { self },
  }
}

function fileHeaders(filename: string, contentType: string) {
  return new Headers({
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Content-Type': contentType,
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
}

export function localDownloadError(c: Context<AcquisitionEnv>, error: unknown): Response {
  c.header('Cache-Control', 'private, no-store')
  if (error instanceof InvalidDownloadResourceRefError) return problem(c, 422, 'invalid-resource-ref', error.message)
  if (error instanceof InvalidLocalDownloadTicketError) return problem(c, 410, 'download-source-expired', error.message)
  if (error instanceof ResourceConflictError) return problem(c, 409, 'download-source-unavailable', error.message)
  if (error instanceof LocalDownloadUnavailableError)
    return problem(c, 502, 'download-source-unavailable', error.message)
  throw error
}
