import { zValidator } from '@hono/zod-validator'
import { boundedCollection, pageRepresentation, problem, setPageLinks } from '@server/kernel/http'
import { BookProviderError, getBook, getBookAuthor, listBookAuthorWorks } from '@server/modules/metadata'
import { metadataProblemResponse } from '@server/modules/requests'
import { isBookMediaKey, isLegacyBookAuthorId } from '@shared/book-address'
import { isAirMetaId } from '@shared/media-key'
import type { BookDetails } from '@shared/types/metadata'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { listRelatedBookWorks } from '../usecases/book-authors'
import { getBookDiscover } from '../usecases/book-discover'
import { discoverBooks, getBookEdition, listBookEditions, readDoubanCover, searchBooks } from '../usecases/book-pages'
import { catalogHref, catalogItem, catalogPage } from './catalog-representations'
import type { ViewsEnv } from './env'

const paging = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(60).default(20),
})
const languageQuery = z.string().trim().min(2).max(35).optional()
const bookQuery = paging
  .extend({
    q: z.string().trim().min(1).max(200).optional(),
    subject: z.string().trim().min(1).max(200).optional(),
    author: z.string().trim().min(1).max(200).optional(),
    language: languageQuery,
  })
  .strict()
  .refine(
    (value) => [value.q, value.subject, value.author].filter(Boolean).length === 1,
    'Provide exactly one of q, subject or author',
  )
  .refine((value) => !value.language || Boolean(value.subject), 'Language is supported for subject lists')
export const mediaKeyParamsSchema = z.object({ mediaKey: z.string().trim().min(1) })
const workParams = z.object({ mediaKey: z.string().refine(isBookMediaKey) })
const bookParams = z.object({
  mediaKey: z
    .string()
    .refine(
      (value) =>
        isBookMediaKey(value) ||
        /^(?:openlibrary:work:OL[0-9]+W|isbn:book:97[89][0-9]{10}|doubanbook:book:[0-9]+)$/.test(value),
    ),
})
const readerQuery = z.object({ language: languageQuery }).strict()
const editionParams = z.object({ mediaKey: z.string().regex(/^openlibrary:edition:OL[0-9]+M$/) })
export const authorParams = z.object({
  id: z.string().refine((id) => isAirMetaId(id) || isLegacyBookAuthorId(id)),
})

export function registerBookRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/books', zValidator('query', bookQuery), async (c) => {
    const input = c.req.valid('query')
    try {
      const result = input.q
        ? await searchBooks(c.get('deps'), input.q, input.page, input.pageSize)
        : await discoverBooks(c.get('deps'), {
            mode: input.author ? 'author' : 'subject',
            subject: input.subject,
            author: input.author,
            period: 'daily',
            page: input.page,
            pageSize: input.pageSize,
            language: input.language,
          })
      return c.json(catalogPage(c, result, result.pageSize))
    } catch (error) {
      return bookProviderErrorResponse(c, error)
    }
  })

  routes.get('/books/discover', zValidator('query', readerQuery), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getBookDiscover(c.get('deps'), c.get('principal').userId, c.req.valid('query').language))
  })

  routes.get('/books/:mediaKey', zValidator('param', bookParams), zValidator('query', readerQuery), async (c) => {
    try {
      const { language } = c.req.valid('query')
      return c.json(bookRepresentation(c, await getBook(c.get('deps'), c.req.valid('param').mediaKey, language)))
    } catch (error) {
      return bookProviderErrorResponse(c, error)
    }
  })

  routes.get('/books/:mediaKey/editions', zValidator('param', workParams), zValidator('query', paging), async (c) => {
    const { page, pageSize } = c.req.valid('query')
    try {
      const result = await listBookEditions(c.get('deps'), c.req.valid('param').mediaKey, page, pageSize)
      setPageLinks(c, { page, pageSize }, result.totalResults)
      return c.json(
        pageRepresentation(
          result.results.map((edition) => ({
            ...edition,
            links: {
              self: catalogHref(c, `/book-editions/${encodeURIComponent(edition.mediaKey)}`),
              book: catalogHref(c, `/books/${encodeURIComponent(c.req.valid('param').mediaKey)}`),
            },
          })),
          page,
          pageSize,
          result.totalResults,
          result.totalPages,
        ),
      )
    } catch (error) {
      return bookProviderErrorResponse(c, error)
    }
  })

  routes.get('/book-authors/:id', zValidator('param', authorParams), zValidator('query', readerQuery), async (c) => {
    try {
      const { language } = c.req.valid('query')
      const author = await getBookAuthor(c.get('deps'), c.req.valid('param').id, language)
      return c.json({
        ...author,
        links: {
          self: catalogHref(c, `/book-authors/${author.id}`),
          works: catalogHref(c, `/book-authors/${author.id}/works`),
        },
      })
    } catch (error) {
      return bookProviderErrorResponse(c, error, 'Author not found')
    }
  })

  routes.get(
    '/book-authors/:id/works',
    zValidator('param', authorParams),
    zValidator('query', paging.extend({ includeHeld: z.literal('true').optional() }).strict()),
    async (c) => {
      const { page, pageSize, includeHeld } = c.req.valid('query')
      try {
        const list = includeHeld ? listRelatedBookWorks : listBookAuthorWorks
        const result = await list(c.get('deps'), c.req.valid('param').id, page, pageSize)
        return c.json(catalogPage(c, result, result.pageSize))
      } catch (error) {
        return bookProviderErrorResponse(c, error, 'Author not found')
      }
    },
  )

  routes.get(
    '/book-editions',
    zValidator(
      'query',
      z
        .object({
          isbn: z
            .string()
            .trim()
            .regex(/^(?:[0-9]{9}[0-9Xx]|[0-9]{13})$/),
          language: z.string().trim().min(2).max(35).optional(),
        })
        .strict(),
    ),
    async (c) => {
      try {
        const { isbn, language } = c.req.valid('query')
        const item = await getBookEdition(c.get('deps'), isbn, language)
        return c.json(boundedCollection([bookRepresentation(c, item)]))
      } catch (error) {
        return bookProviderErrorResponse(c, error)
      }
    },
  )

  routes.get(
    '/book-editions/:mediaKey',
    zValidator('param', editionParams),
    zValidator('query', readerQuery),
    async (c) => {
      try {
        const { language } = c.req.valid('query')
        return c.json(bookRepresentation(c, await getBook(c.get('deps'), c.req.valid('param').mediaKey, language)))
      } catch (error) {
        return bookProviderErrorResponse(c, error)
      }
    },
  )
}

export function registerBookCoverRoutes(routes: Hono<ViewsEnv>) {
  routes.get(
    '/book-covers/douban',
    zValidator('query', z.object({ url: z.string().url().max(200) }).strict()),
    async (c) => {
      const cover = await readDoubanCover(c.get('deps'), c.req.valid('query').url)
      return cover ?? problem(c, 404, 'not-found', 'Cover not found')
    },
  )
}

function bookRepresentation(c: Context<ViewsEnv>, item: BookDetails) {
  const result = catalogItem(c, item)
  if (item.workKey && item.mediaKey !== item.workKey)
    result.links.book = catalogHref(c, `/books/${encodeURIComponent(item.workKey)}`)
  return result
}

function bookProviderErrorResponse(c: Context<ViewsEnv>, error: unknown, notFound = 'Book not found') {
  if (!(error instanceof BookProviderError)) throw error
  const metadataFailure = metadataProblemResponse(c, error)
  if (metadataFailure) return metadataFailure
  const status = error.status === 400 || error.status === 404 ? error.status : 502
  return problem(
    c,
    status,
    status === 404 ? 'not-found' : status === 400 ? 'validation-error' : 'upstream-unavailable',
    status === 404 ? notFound : status === 400 ? error.message : 'The book provider is unavailable',
  )
}
