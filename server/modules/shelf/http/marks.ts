import { zValidator } from '@hono/zod-validator'
import { pageQuery, pageRepresentation, pageResponse, setPageLinks } from '@server/kernel/http'
import { getMediaKeyLibraryKind } from '@shared/media-key'
import { LIBRARY_MARK_ORDERS } from '@shared/types/shelf'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  deleteLibraryState,
  type LibraryState,
  listLibrary,
  listLibraryStates,
  savedReadingCard,
  saveLibraryState,
  setWatchedState,
} from '../usecases/member-state'
import type { ShelfEnv } from './env'
import { mediaKeyParamsSchema } from './schemas'

const libraryStatesQuerySchema = pageQuery({ pageSize: 200, maxPageSize: 500 }).strict()

const libraryQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(36),
  language: z.string().trim().min(2).optional(),
  kind: z.enum(['all', 'movie', 'tv', 'music', 'book']).default('all'),
  status: z.enum(['all', 'saved', 'unwatched', 'watched']).default('all'),
  onlyInLibrary: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  orderBy: z.enum(LIBRARY_MARK_ORDERS).optional(),
})

const libraryResourceStateSchema = z.object({
  status: z.enum(['saved', 'watched']).default('saved'),
  language: z.string().trim().min(2).optional(),
  readingPreview: z
    .object({ title: z.string().trim().min(1).max(500), coverUrl: z.string().max(2048).nullable() })
    .optional(),
})

export function registerMarkRoutes(routes: Hono<ShelfEnv>) {
  routes.get('/library-items', zValidator('query', libraryQuerySchema), async (c) => {
    const page = await listLibrary(c.get('deps'), c.get('user').id, c.req.valid('query'))
    setPageLinks(c, c.req.valid('query'), page.totalResults)
    return c.json(pageRepresentation(page.items, page.page, page.pageSize, page.totalResults, page.totalPages))
  })

  routes.get('/library-states', zValidator('query', libraryStatesQuerySchema), async (c) => {
    const page = c.req.valid('query')
    const result = await listLibraryStates(c.get('deps'), c.get('user').id, page)
    return pageResponse(c, page, result.items, result.total)
  })

  routes.put(
    '/library-items/:mediaKey',
    zValidator('param', mediaKeyParamsSchema),
    zValidator('json', libraryResourceStateSchema),
    async (c) => {
      const mediaKey = decodeRouteMediaKey(c.req.valid('param').mediaKey)
      const kind = getMediaKeyLibraryKind(mediaKey)
      if (!kind) return c.json({ error: 'Library media key is invalid.' }, 422)
      const input = { mediaKey, kind, ...c.req.valid('json') }
      const deps = c.get('deps')
      const userId = c.get('user').id
      const options = { language: input.language, readingPreview: input.readingPreview }
      const row =
        input.status === 'watched'
          ? await setWatchedState(deps, userId, input, true, undefined, options)
          : ((await setWatchedState(deps, userId, input, false, undefined, options)) ??
            (await saveLibraryState(deps, userId, input, undefined, options)))

      if (!row) return c.json({ error: 'Library item not found.' }, 404)
      return c.json({ ...toLibraryStateResponse(row), readingCard: await savedReadingCard(deps, row) })
    },
  )

  routes.delete('/library-items/:mediaKey', zValidator('param', mediaKeyParamsSchema), async (c) => {
    const mediaKey = decodeRouteMediaKey(c.req.valid('param').mediaKey)
    const kind = getMediaKeyLibraryKind(mediaKey)
    if (!kind) return c.json({ error: 'Library media key is invalid.' }, 422)

    const deleted = await deleteLibraryState(c.get('deps'), c.get('user').id, { mediaKey, kind })
    if (!deleted) return c.json({ error: 'Library item not found.' }, 404)
    return c.body(null, 204)
  })
}

function decodeRouteMediaKey(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function toLibraryStateResponse(row: LibraryState) {
  return {
    mediaKey: row.mediaKey,
    id: row.tmdbId,
    kind: row.kind,
    savedAt: row.savedAt,
    watchedAt: row.watchedAt,
    updatedAt: row.updatedAt,
  }
}
