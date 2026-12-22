import { airMetaIdOf, airMetaKey, buildMediaKey, parseMediaKey } from '@shared/media-key'
import { z } from 'zod'
import { type BookProvider, BookProviderError, type ComposedBookResponses, type ComposedBooks } from '../ports'
import { catalogNames } from './airmeta-names'
import { AIRMETA_ORIGIN, airmetaProblem, throwIfMetadataBusy } from './metadata-cloud'

const nullableText = z.string().nullable()
const nullableNumber = z.number().nullable()
const strings = z.array(z.string())
const author = z.object({
  airmetaId: nullableText,
  id: nullableText,
  name: nullableText,
  names: catalogNames,
  doubanId: nullableText.optional(),
})
const listItem = z.object({
  airmetaId: nullableText,
  work: nullableText,
  doubanId: nullableText.optional(),
  doubanIds: strings.optional(),
  title: z.string(),
  localizedTitle: nullableText,
  names: catalogNames,
  authors: z.array(author).optional(),
  languages: strings.optional(),
  firstPublishYear: nullableNumber,
  coverUrl: nullableText,
  isbns13: strings,
  isbnCount: z.number().optional(),
})
export const bookPageSchema = z.object({
  items: z.array(listItem),
  pagination: z.object({ page: z.number(), pageSize: z.number(), total: nullableNumber, totalPages: nullableNumber }),
  degraded: z.boolean().optional(),
})
const pageSchema = bookPageSchema
const workSchema = listItem.extend({
  requestedId: z.string(),
  identity: z.object({ aliases: strings }).nullish(),
  degraded: z.boolean(),
  degradedSources: z.array(z.string()).optional(),
  originalTitle: nullableText,
  description: nullableText,
  subjects: strings,
  thumbnailUrl: nullableText,
  pages: nullableNumber,
  publisher: nullableText,
  series: nullableText,
  translators: strings,
  rating: z.object({ value: z.number(), count: z.number(), source: z.enum(['doubanbook', 'googlebooks']) }).nullable(),
  editions: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      year: nullableNumber,
      isbn13: nullableText,
      language: nullableText,
    }),
  ),
})

const authorSchema = z.object({
  airmetaId: z.string(),
  id: z.string(),
  name: z.string(),
  alternateNames: z.array(z.string()),
  photoUrl: z.string().nullable(),
  birthYear: z.number().nullable(),
  deathYear: z.number().nullable(),
  biography: z.object({ summary: z.string(), url: z.string() }).nullable(),
})

const schemas: { [K in keyof ComposedBookResponses]: z.ZodType<ComposedBookResponses[K]> } = {
  page: pageSchema,
  work: workSchema,
  author: authorSchema,
}

const editionItem = z.object({
  key: z.string(),
  title: z.string(),
  year: nullableNumber,
  isbn13: nullableText,
  language: nullableText,
})
const editionDetails = z.object({
  airmetaId: nullableText,
  edition: z.string(),
  work: nullableText,
  title: z.string(),
  subtitle: nullableText,
  description: nullableText,
  names: catalogNames,
  authors: z.array(z.object({ airmetaId: nullableText, name: z.string(), names: catalogNames })),
  subjects: strings,
  firstPublishYear: nullableNumber,
  coverUrl: nullableText,
  publisher: nullableText,
  pages: nullableNumber,
  languages: strings,
  isbns13: strings,
  editions: z.array(editionItem),
})
const editionPage = z.object({
  items: z.array(editionItem.extend({ languages: strings, isbns13: strings })),
  pagination: z.object({ page: z.number(), total: z.number(), totalPages: z.number() }),
})

const editionKey = (id: string) => buildMediaKey({ provider: 'openlibrary', resourceType: 'edition', id })

function editionSummary(item: z.infer<typeof editionItem> & { languages?: string[]; isbns13?: string[] }) {
  return {
    mediaKey: editionKey(item.key),
    openLibraryId: item.key,
    title: item.title,
    publishYear: item.year,
    languages: item.languages ?? (item.language ? [item.language] : []),
    isbnCandidates: item.isbns13 ?? (item.isbn13 ? [item.isbn13] : []),
  }
}

export function createAirMetaBooks(
  origin = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
): ComposedBooks & BookProvider {
  async function read<T>(
    schema: z.ZodType<T>,
    path: string,
    params = new URLSearchParams(),
    options?: Parameters<ComposedBooks['read']>[3],
  ): Promise<T> {
    const url = new URL(`/api/book/${path}`, origin)
    url.search = params.toString()
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? 15_000)
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    }).catch(() => {
      options?.signal?.throwIfAborted()
      throw new BookProviderError('AirMeta books unavailable', 502)
    })
    await throwIfMetadataBusy(response, url, origin)
    if (!response.ok) {
      const problem = await airmetaProblem(response)
      await response.body?.cancel()
      throw new BookProviderError(
        problem.detail ?? 'AirMeta book request failed',
        response.status === 422 ? 400 : response.status,
        problem.code ?? 'BOOK_PROVIDER_FAILED',
      )
    }
    const parsed = schema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) throw new BookProviderError('Invalid AirMeta book response', 502)
    return parsed.data
  }

  return {
    read: (kind, path, params, options) => read(schemas[kind], path, params, options),
    async details(mediaKey) {
      const key = parseMediaKey(mediaKey)
      if (key?.provider !== 'openlibrary' || key.resourceType !== 'edition')
        throw new BookProviderError('Invalid book edition identifier', 400)
      const book = await read(editionDetails, `editions/${encodeURIComponent(key.id)}`)
      const editions = book.editions.map(editionSummary)
      const authorRefs = book.authors.map(({ airmetaId, name, names }) => ({ id: airmetaId, name, names }))
      return {
        mediaKey,
        title: book.title,
        names: book.names,
        subtitle: book.subtitle,
        authors: book.authors.map(({ name }) => name),
        authorRefs,
        authorIds: authorRefs.flatMap(({ id }) => (id ? [id] : [])),
        languages: book.languages,
        firstPublishYear: book.firstPublishYear,
        coverUrl: book.coverUrl,
        isbnCandidates: book.isbns13,
        editionKeys: editions.map(({ mediaKey }) => mediaKey),
        aliases: [],
        description: book.description,
        subjects: book.subjects,
        covers: book.coverUrl ? [{ url: book.coverUrl, size: 'large', source: 'openlibrary' }] : [],
        workKey: book.airmetaId ? airMetaKey('book', book.airmetaId) : null,
        editionKey: mediaKey,
        editions,
        pageCount: book.pages,
        publisher: book.publisher,
      }
    },
    async editions(mediaKey, page, pageSize) {
      const id = airMetaIdOf(mediaKey, 'book')
      if (!id) throw new BookProviderError('Invalid book identifier', 400)
      const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
      const result = await read(editionPage, `works/${encodeURIComponent(id)}/editions`, query)
      return {
        results: result.items.map(editionSummary),
        page: result.pagination.page,
        totalPages: result.pagination.totalPages,
        totalResults: result.pagination.total,
      }
    },
  }
}
