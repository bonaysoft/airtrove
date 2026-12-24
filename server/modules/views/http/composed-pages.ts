import { zValidator } from '@hono/zod-validator'
import { boundedCollection, pageQuery, pageResponse, pageSlice, problem } from '@server/kernel/http'
import { bookLibraryLinks, musicLibraryLinks } from '@server/modules/library'
import { BookProviderError, calendarRangeDays } from '@server/modules/metadata'
import { requestRepresentation } from '@server/modules/requests'
import { getLibraryBook, listLibraryBooks } from '@server/modules/shelf'
import { getSubscription } from '@server/modules/subscriptions'
import { bookAuthorKey, isBookMediaKey } from '@shared/book-address'
import {
  BOOK_LIBRARY_FORMATS,
  BOOK_LIBRARY_ORDER_BY,
  BOOK_LIBRARY_ORDERS,
  BOOK_LIBRARY_SORTS,
  BOOK_READING_STATES,
  type BookLibraryOrderBy,
  type BookLibrarySort,
  bookLibraryFacets,
  filterBookLibrary,
} from '@shared/book-library'
import { parseAirMetaKey, parseEditionKey } from '@shared/media-key'
import { CALENDAR_MAX_RANGE_DAYS } from '@shared/types/views'
import type { Hono } from 'hono'
import { z } from 'zod'
import { getBookDiscover } from '../usecases/book-discover'
import { listCalendarEntries } from '../usecases/calendar'
import {
  heldBooksByAuthor,
  listOpenBookRequests,
  readMusicPageState,
  readPlaylistPage,
} from '../usecases/composed-pages'
import { readerQuery } from './books'
import type { ViewsEnv } from './env'

const calendarDate = z.iso.date()
const calendarQuerySchema = z
  .object({
    from: calendarDate,
    to: calendarDate,
    language: z.string().trim().min(2).optional(),
  })
  .refine((value) => value.from <= value.to, { path: ['to'], message: 'to must not be before from' })
  .refine((value) => calendarRangeDays(value) <= CALENDAR_MAX_RANGE_DAYS, {
    path: ['to'],
    message: `The range may cover at most ${CALENDAR_MAX_RANGE_DAYS} days`,
  })

const bookKeyParamsSchema = z.object({
  mediaKey: z.string().trim().refine(isBookMediaKey, 'A book identifier is required'),
})
const booksQuerySchema = pageQuery({ pageSize: 40, maxPageSize: 100 })
  .extend({
    author: z
      .string()
      .regex(/^(?:OL[0-9]+A|douban-[1-9][0-9]{0,15})$/)
      .optional(),
    format: z.enum(BOOK_LIBRARY_FORMATS).default('all'),
    state: z.enum(BOOK_READING_STATES).optional(),
    subject: z.string().trim().min(1).max(200).optional(),
    orderBy: z.enum(BOOK_LIBRARY_ORDERS).default(BOOK_LIBRARY_ORDER_BY.added),
  })
  .strict()

const BOOK_SORT_BY_ORDER = Object.fromEntries(
  BOOK_LIBRARY_SORTS.map((sort) => [BOOK_LIBRARY_ORDER_BY[sort], sort]),
) as Record<BookLibraryOrderBy, BookLibrarySort>

export function registerCalendarRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/calendar-entries', zValidator('query', calendarQuerySchema), async (c) => {
    const items = await listCalendarEntries(c.get('deps'), c.get('user').id, c.req.valid('query'))
    return c.json(boundedCollection(items))
  })
}

export function registerMusicPageRoutes(routes: Hono<ViewsEnv>) {
  const musicKey = z.string().refine((key) => Boolean(parseAirMetaKey(key) || parseEditionKey(key)))
  routes.get(
    '/music-page-states/:mediaKey',
    zValidator('param', z.object({ mediaKey: musicKey })),
    zValidator('query', z.object({ requestedKey: musicKey.optional(), artistKey: musicKey.optional() })),
    async (c) => {
      const { requestedKey, artistKey } = c.req.valid('query')
      const { request, albumRequests, ...state } = await readMusicPageState(
        c.get('deps'),
        c.get('user').id,
        c.req.valid('param').mediaKey,
        requestedKey,
        artistKey,
        musicLibraryLinks(c),
      )
      return c.json({
        ...state,
        request: request ? requestRepresentation(c, request, true) : null,
        albumRequests: albumRequests.map((item) => requestRepresentation(c, item, true)),
      })
    },
  )
}

export function registerPlaylistPageRoutes(routes: Hono<ViewsEnv>) {
  routes.get(
    '/playlists/:playlistId',
    zValidator('param', z.object({ playlistId: z.string().trim().min(1).max(200) })),
    async (c) => {
      c.header('Cache-Control', 'private, no-store')
      return c.json(await readPlaylistPage(c.get('deps'), c.get('user').id, c.req.valid('param').playlistId))
    },
  )
}

export function registerBookPageRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/book-discovery', zValidator('query', readerQuery), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getBookDiscover(c.get('deps'), c.get('principal').userId, c.req.valid('query').language))
  })

  routes.get('/library-books', zValidator('query', booksQuerySchema), async (c) => {
    const { author, page: pageNumber, pageSize, format, state, subject, orderBy } = c.req.valid('query')
    const page = { page: pageNumber, pageSize }
    const filter = { format, state, subject, sort: BOOK_SORT_BY_ORDER[orderBy] }
    if (!author) {
      const books = await listLibraryBooks(c.get('deps'), c.get('user').id)
      const kept = filterBookLibrary(books, filter)
      return pageResponse(c, page, pageSlice(kept, page), kept.length, bookLibraryFacets(books))
    }
    try {
      const deps = c.get('deps')
      const userId = c.get('user').id
      const key = bookAuthorKey(author)
      const [books, follow, requests] = await Promise.all([
        listLibraryBooks(deps, userId),
        key ? getSubscription(deps, userId, key) : null,
        listOpenBookRequests(deps),
      ])
      const kept = filterBookLibrary(heldBooksByAuthor(books, author), filter)
      return pageResponse(c, page, pageSlice(kept, page), kept.length, {
        follow,
        requests: requests.map((request) => requestRepresentation(c, request, true)),
      })
    } catch (error) {
      if (!(error instanceof BookProviderError)) throw error
      if (error.status === 404) return problem(c, 404, 'not-found', 'Author not found')
      return problem(c, 502, 'upstream-unavailable', 'The book provider is unavailable')
    }
  })

  routes.get('/library-books/:mediaKey', zValidator('param', bookKeyParamsSchema), async (c) => {
    const deps = c.get('deps')
    const userId = c.get('user').id
    const { mediaKey } = c.req.valid('param')
    const details = getLibraryBook(deps, userId, mediaKey, bookLibraryLinks(c))
    if (c.req.query('include') === 'requests') {
      const [held, requests] = await Promise.all([details, deps.requestsRepo.listForItems(userId, [mediaKey])])
      return c.json({
        ...held,
        requests: requests
          .filter((item) => ['pending', 'approved'].includes(item.status))
          .map((item) => requestRepresentation(c, item, true)),
      })
    }
    const held = await details
    return held ? c.json(held) : problem(c, 404, 'not-found', 'The library holds none of this book')
  })
}
