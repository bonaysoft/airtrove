import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { problem, type RequestEnv } from '@server/kernel/http'
import type { Context } from 'hono'
import { PlaybackRefusedError } from '../ports'
import { ArchivedFileError, type ArchivedFileStream } from '../usecases/stored-files'

export function respondWithArchivedFile<E extends RequestEnv>(c: Context<E>, stream: ArchivedFileStream): Response {
  if (stream.kind === 'redirect') {
    c.header('Cache-Control', 'private, no-store')
    return c.redirect(stream.location, 302)
  }
  if (stream.kind === 'playlist') {
    return new Response(stream.body, {
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'private, no-store' },
    })
  }
  const headers = new Headers(stream.response.headers)
  headers.set('Cache-Control', 'private, no-store')
  return new Response(stream.response.body, { status: stream.response.status, headers })
}

export function archivedFileError<E extends RequestEnv>(c: Context<E>, error: unknown): Response {
  if (error instanceof ArchivedFileError) {
    if (error.reason === 'file-not-found') return problem(c, 404, 'not-found', error.message)
    return problem(c, 409, 'stream-link-unsupported', 'The storage cannot be played from', error.message)
  }
  if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
  if (error instanceof PlaybackRefusedError)
    return problem(c, 409, 'uc-playback-refused', 'The UC account cannot play this file outside UC', error.message)
  if (error instanceof ResourceConflictError) return problem(c, 409, 'not-streamable', error.message)
  throw error
}
