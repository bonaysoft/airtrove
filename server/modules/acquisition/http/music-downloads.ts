import { zValidator } from '@hono/zod-validator'
import { idParamsSchema, problem } from '@server/kernel/http'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { type MusicFileTags, prepareMusicFile, supportsMusicFileTagging } from '../music-tags'
import { fetchNeteaseMusicCover } from '../music-tags/cover-loader'
import type { ResolvedMusicResource } from '../ports'
import { MusicDownloadError, resolveMusicTrackDownload } from '../usecases/music-downloads'
import type { AcquisitionEnv } from './env'

const downloadKeyQuerySchema = z.object({
  key: z.string().trim().min(32).max(256),
})

export function registerPublicMusicDownloadRoutes(routes: Hono<AcquisitionEnv>) {
  routes.on(
    ['GET', 'HEAD'],
    '/music/tracks/:id/content',
    zValidator('param', idParamsSchema),
    zValidator('query', downloadKeyQuerySchema),
    async (c) => {
      try {
        const { resource, filename, tags } = await resolveMusicTrackDownload(
          c.get('deps'),
          c.env,
          c.req.valid('param').id,
          c.req.valid('query').key,
        )
        return await deliverMusicResource(c.req.method, resource, filename, tags, c.env.settings.musicAutoTagging)
      } catch (error) {
        const status = error instanceof MusicDownloadError ? error.status : 502
        return c.json({ error: error instanceof Error ? error.message : 'Music download failed.' }, status)
      }
    },
  )
}

export function musicDownloadProblem(c: Context<AcquisitionEnv>, error: MusicDownloadError): Response {
  return error.problemType === 'music-source-not-configured'
    ? problem(c, error.status, 'music-source-not-configured', 'No music source is set up', error.message)
    : problem(c, error.status, 'music-download-unavailable', 'The music download is unavailable')
}

async function fetchRecording(resource: ResolvedMusicResource) {
  const response = await fetch(resource.url, { headers: resource.headers, redirect: 'manual' })
  const length = parseContentLength(response.headers.get('content-length'))
  if (
    response.status !== 200 ||
    !response.body ||
    (length !== null && resource.contentLength !== null && length !== resource.contentLength)
  ) {
    await response.body?.cancel()
    throw new MusicDownloadError('The music index did not supply a complete recording.', 502)
  }
  return { body: response.body, contentLength: length ?? resource.contentLength }
}

function inspectMusicResource(resource: ResolvedMusicResource, filename: string): Response {
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Content-Type': resource.contentType ?? contentTypeFor(resource.extension),
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
  if (resource.contentLength !== null) headers.set('Content-Length', String(resource.contentLength))
  return new Response(null, { status: 200, headers })
}

export async function deliverMusicResource(
  method: string,
  resource: ResolvedMusicResource,
  filename: string,
  tags: MusicFileTags,
  autoTaggingEnabled: boolean,
): Promise<Response> {
  if (method === 'HEAD') return inspectMusicResource(resource, filename)
  const original = await fetchRecording(resource)
  let prepared: { body: ReadableStream<Uint8Array>; contentLength: number | null } = original
  if (autoTaggingEnabled && supportsMusicFileTagging(resource.extension)) {
    const tagged = await prepareMusicFile(
      original.body,
      resource.extension,
      tags,
      original.contentLength,
      fetchNeteaseMusicCover,
    )
    prepared = tagged.body ? { body: tagged.body, contentLength: tagged.contentLength } : await fetchRecording(resource)
  }
  const body =
    prepared === original || prepared.contentLength === null
      ? prepared.body
      : pipeToFixedLengthStream(prepared.body, prepared.contentLength)
  return new Response(body, {
    status: 200,
    headers: {
      'Accept-Ranges': 'none',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Content-Type': resource.contentType ?? contentTypeFor(resource.extension),
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

function pipeToFixedLengthStream(body: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const { readable, writable } = new FixedLengthStream(length)
  void body.pipeTo(writable)
  return readable
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null
  const length = Number(value)
  return Number.isSafeInteger(length) && length >= 0 ? length : null
}

function contentTypeFor(extension: string): string {
  const format = extension.toLowerCase()
  if (format === 'flac') return 'audio/flac'
  if (format === 'aac') return 'audio/aac'
  if (format === 'm4a' || format === 'm4b' || format === 'mp4') return 'audio/mp4'
  if (format === 'ogg' || format === 'oga') return 'audio/ogg'
  return 'audio/mpeg'
}
