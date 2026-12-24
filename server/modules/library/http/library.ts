import { zValidator } from '@hono/zod-validator'
import { boundedCollection, pageQuery, pageResponse, pageSlice } from '@server/kernel/http'
import {
  LIBRARY_TITLE_KINDS,
  LIBRARY_TITLE_ORDER_BY,
  LIBRARY_TITLE_ORDERS,
  LIBRARY_TITLE_SORTS,
  type LibraryTitleOrderBy,
  type LibraryTitleSort,
} from '@shared/types/library'
import type { Hono } from 'hono'
import { z } from 'zod'
import { listRecentLibraryTitles } from '../usecases/home'
import { listLibraryTitles } from '../usecases/library-titles'
import type { LibraryEnv } from './env'

const libraryTitlesQuerySchema = pageQuery({ pageSize: 40, maxPageSize: 100 })
  .extend({
    kind: z.enum(LIBRARY_TITLE_KINDS).default('all'),
    genre: z.string().trim().min(1).max(100).optional(),
    orderBy: z.enum(LIBRARY_TITLE_ORDERS).default(LIBRARY_TITLE_ORDER_BY.added),
    language: z.string().trim().min(2).optional(),
  })
  .strict()

const SORT_BY_ORDER = Object.fromEntries(
  LIBRARY_TITLE_SORTS.map((sort) => [LIBRARY_TITLE_ORDER_BY[sort], sort]),
) as Record<LibraryTitleOrderBy, LibraryTitleSort>

const recentTitlesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(40).default(20),
    language: z.string().trim().min(2).optional(),
  })
  .strict()

export function registerLibraryRoutes(routes: Hono<LibraryEnv>) {
  routes.get('/library-titles', zValidator('query', libraryTitlesQuerySchema), async (c) => {
    const { orderBy, page, pageSize, ...query } = c.req.valid('query')
    const titles = await listLibraryTitles(c.get('deps'), { ...query, sort: SORT_BY_ORDER[orderBy] })
    c.header('Cache-Control', 'private, no-store')
    const window = { page, pageSize }
    return pageResponse(c, window, pageSlice(titles.items, window), titles.items.length, { genres: titles.genres })
  })

  routes.get('/recent-library-titles', zValidator('query', recentTitlesQuerySchema), async (c) => {
    const { limit } = c.req.valid('query')
    const titles = await listRecentLibraryTitles(c.get('deps'), limit)
    c.header('Cache-Control', 'private, no-store')
    const { items, ...rest } = titles
    return c.json(boundedCollection(items, rest))
  })
}
