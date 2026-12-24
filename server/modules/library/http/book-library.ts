import { ResourceNotFoundError } from '@server/kernel/errors'
import { problem } from '@server/kernel/http'
import { archivedFileError, credentialsSecret, respondWithArchivedFile } from '@server/modules/storage'
import type { Hono } from 'hono'
import { z } from 'zod'
import { type BookLibraryLinks, openLibraryBookFile } from '../usecases/book-files'
import type { LibraryEnv } from './env'
import { libraryFileId } from './schemas'

const fileParamsSchema = z.object({ fileId: libraryFileId })
export function bookLibraryLinks(c: { req: { url: string } }): BookLibraryLinks {
  const api = `${new URL(c.req.url).origin}/api`
  return {
    fileContent: (fileId) => `${api}/media-files/${fileId}/content`,
    fileDownload: (fileId) => `${api}/media-files/${fileId}/content?download=1`,
  }
}

export function registerBookLibraryRoutes(routes: Hono<LibraryEnv>) {
  routes.on(['GET', 'HEAD'], '/media-files/:fileId/content', async (c) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'Book file not found')
    try {
      const opened = await openLibraryBookFile(c.get('deps'), credentialsSecret(c), {
        fileId: params.data.fileId,
        range: c.req.header('Range'),
        method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
        download: c.req.query('download') === '1',
      })
      const response = respondWithArchivedFile(c, opened.stream)
      if (opened.stream.kind === 'redirect') return response
      const headers = new Headers(response.headers)
      if (!headers.get('Content-Type') || headers.get('Content-Type') === 'application/octet-stream') {
        headers.set('Content-Type', opened.contentType)
      }
      if (c.req.query('download') === '1') {
        headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(opened.fileName)}`)
      }
      return new Response(response.body, { status: response.status, headers })
    } catch (error) {
      if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
      return archivedFileError(c, error)
    }
  })
}
