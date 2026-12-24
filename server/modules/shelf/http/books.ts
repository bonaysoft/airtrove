import { zValidator } from '@hono/zod-validator'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { pageQuery, pageResponse, pageWindow, problem, requireMergePatch } from '@server/kernel/http'
import { libraryFileId } from '@server/modules/library'
import { isBookMediaKey } from '@shared/book-address'
import { BOOK_FORMATS } from '@shared/types/library'
import { BOOK_ANNOTATION_COLORS } from '@shared/types/shelf'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  createBookAnnotation,
  deleteBookAnnotation,
  getBookAnnotation,
  listBookAnnotations,
  updateBookAnnotation,
} from '../usecases/book-annotations'
import { saveBookProgress } from '../usecases/book-places'
import type { ShelfEnv } from './env'

const bookKeyParamsSchema = z.object({
  mediaKey: z.string().trim().refine(isBookMediaKey, 'A book identifier is required'),
})
const annotationsPageQuery = pageQuery({ pageSize: 100, maxPageSize: 100 })
const progressParamsSchema = bookKeyParamsSchema.extend({ format: z.enum(BOOK_FORMATS) })
const progressSchema = z
  .object({
    fileId: libraryFileId,
    location: z.string().trim().min(1).max(2000),
    fraction: z.number().min(0).max(1),
    chapter: z.string().trim().max(300).nullable().optional(),
  })
  .strict()
const fileParamsSchema = z.object({ fileId: libraryFileId })
const annotationParamsSchema = fileParamsSchema.extend({ annotationId: z.string().uuid() })
const noteSchema = z.string().max(5000).nullable()
const annotationInputSchema = z
  .object({
    location: z.string().trim().min(1).max(2000),
    quote: z.string().trim().min(1).max(5000),
    color: z.enum(BOOK_ANNOTATION_COLORS),
    note: noteSchema.optional(),
    chapter: z.string().trim().max(300).nullable().optional(),
  })
  .strict()
const annotationPatchSchema = z
  .object({ color: z.enum(BOOK_ANNOTATION_COLORS).optional(), note: noteSchema.optional() })
  .strict()

export function registerBookRoutes(routes: Hono<ShelfEnv>) {
  routes.put(
    '/library-books/:mediaKey/progress/:format',
    zValidator('param', progressParamsSchema),
    zValidator('json', progressSchema),
    async (c) => {
      const { mediaKey, format } = c.req.valid('param')
      try {
        return c.json(await saveBookProgress(c.get('deps'), c.get('user').id, mediaKey, format, c.req.valid('json')))
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
        if (error instanceof ResourceConflictError) return problem(c, 409, 'book-format-mismatch', error.message)
        throw error
      }
    },
  )

  routes.get(
    '/media-files/:fileId/annotations',
    zValidator('param', fileParamsSchema),
    zValidator('query', annotationsPageQuery),
    async (c) => {
      c.header('Cache-Control', 'private, no-store')
      const page = c.req.valid('query')
      try {
        const result = await listBookAnnotations(
          c.get('deps'),
          c.get('user').id,
          c.req.valid('param').fileId,
          pageWindow(page),
        )
        return pageResponse(c, page, result.items, result.total)
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
        throw error
      }
    },
  )

  routes.post(
    '/media-files/:fileId/annotations',
    zValidator('param', fileParamsSchema),
    zValidator('json', annotationInputSchema),
    async (c) => {
      const { fileId } = c.req.valid('param')
      try {
        const annotation = await createBookAnnotation(c.get('deps'), c.get('user').id, fileId, c.req.valid('json'))
        c.header('Location', new URL(`/api/media-files/${fileId}/annotations/${annotation.id}`, c.req.url).toString())
        return c.json(annotation, 201)
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
        throw error
      }
    },
  )

  routes.get(
    '/media-files/:fileId/annotations/:annotationId',
    zValidator('param', annotationParamsSchema),
    async (c) => {
      const { fileId, annotationId } = c.req.valid('param')
      c.header('Cache-Control', 'private, no-store')
      const annotation = await getBookAnnotation(c.get('deps'), c.get('user').id, fileId, annotationId)
      if (!annotation) return problem(c, 404, 'not-found', 'Annotation not found')
      return c.json(annotation)
    },
  )

  routes.patch(
    '/media-files/:fileId/annotations/:annotationId',
    zValidator('param', annotationParamsSchema),
    zValidator('json', annotationPatchSchema),
    async (c) => {
      const unsupported = requireMergePatch(c)
      if (unsupported) return unsupported
      const { fileId, annotationId } = c.req.valid('param')
      try {
        return c.json(
          await updateBookAnnotation(c.get('deps'), c.get('user').id, fileId, annotationId, c.req.valid('json')),
        )
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
        throw error
      }
    },
  )

  routes.delete(
    '/media-files/:fileId/annotations/:annotationId',
    zValidator('param', annotationParamsSchema),
    async (c) => {
      const { fileId, annotationId } = c.req.valid('param')
      try {
        await deleteBookAnnotation(c.get('deps'), c.get('user').id, fileId, annotationId)
        return c.body(null, 204)
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
        throw error
      }
    },
  )
}
