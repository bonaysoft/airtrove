import { airMetaKey, buildMediaKey, parseAirMetaKey, parseMediaKey } from '@shared/media-key'
import type { BookDetails, BookSearchItem, ResourcePage } from '@shared/types/metadata'
import {
  type BookListItem,
  BookProviderError,
  type ComposedBookResponses,
  type Metadata,
  type MetadataReadOptions,
} from '../ports'
import type { Deps } from './deps'

type BookReadDeps = Pick<Deps, 'siteSettings' | 'userSettings'> & Metadata

export function doubanCoverPath(url: string | null): string | null {
  return url ? `/api/book-covers/douban?url=${encodeURIComponent(url)}` : null
}

export function bookImage(url: string | null): string | null {
  return url && /^https:\/\/img\d+\.doubanio\.com\//.test(url) ? doubanCoverPath(url) : url
}

export async function readComposedBook<K extends keyof ComposedBookResponses>(
  deps: BookReadDeps,
  path: string,
  params: URLSearchParams,
  kind: K,
  options?: MetadataReadOptions,
): Promise<ComposedBookResponses[K]> {
  if (!deps.composedBooks) throw new BookProviderError('AirMeta books unavailable', 502)
  return deps.composedBooks.read(kind, path, params, options)
}

export const isbnKey = (id: string) => buildMediaKey({ provider: 'isbn', resourceType: 'book', id })

function givenBookId(mediaKey: string): string | null {
  const airmeta = parseAirMetaKey(mediaKey)
  if (airmeta) return airmeta.kind === 'book' ? airmeta.id : null
  const key = parseMediaKey(mediaKey)
  if (key?.provider === 'openlibrary' && key.resourceType === 'work') return key.id
  if (key?.provider === 'isbn' && key.resourceType === 'book') return `isbn:${key.id}`
  if (key?.provider === 'doubanbook' && key.resourceType === 'book') return `douban:${key.id}`
  return null
}

function card(item: BookListItem, mediaKey: string): BookSearchItem {
  const title = item.title.trim()
  const localizedTitle = item.localizedTitle?.trim()
  const authorRefs = (item.authors ?? []).flatMap(({ name, names, airmetaId }) =>
    name ? [{ name, names, id: airmetaId }] : [],
  )
  return {
    mediaKey,
    title: localizedTitle || title,
    names: item.names,
    authors: authorRefs.map(({ name }) => name),
    authorRefs,
    languages: item.languages ?? [],
    firstPublishYear: item.firstPublishYear,
    coverUrl: bookImage(item.coverUrl),
    isbnCandidates: item.isbns13,
    isbnCount: item.isbnCount ?? item.isbns13.length,
    editionKeys: [],
    aliases: title && localizedTitle && title !== localizedTitle ? [title] : [],
  }
}

export function bookListResults(items: BookListItem[]): BookSearchItem[] {
  return items.flatMap((item) => (item.airmetaId ? [card(item, airMetaKey('book', item.airmetaId))] : []))
}

export async function readBookPage(
  deps: Deps,
  path: string,
  page: number,
  pageSize: number,
  filter: Record<string, string> = {},
  options?: MetadataReadOptions,
): Promise<ResourcePage<BookSearchItem> & { pageSize: number }> {
  const body = await readComposedBook(
    deps,
    path,
    new URLSearchParams({ page: String(page), pageSize: String(pageSize), ...filter }),
    'page',
    options,
  )
  const results = bookListResults(body.items)
  const size = body.pagination.pageSize
  const totalPages = body.pagination.totalPages ?? page + Number(results.length >= size)
  return {
    results,
    page: body.pagination.page,
    pageSize: size,
    totalPages,
    totalResults: body.pagination.total ?? (page - 1) * size + results.length,
  }
}

export async function getBook(deps: BookReadDeps, mediaKey: string, language?: string): Promise<BookDetails> {
  const key = parseMediaKey(mediaKey)
  if (key?.provider === 'openlibrary' && key.resourceType === 'edition') {
    return deps.bookProvider.details(mediaKey)
  }
  const id = givenBookId(mediaKey)
  if (!id) throw new BookProviderError('Unsupported book media key', 400)
  const book = await readComposedBook(
    deps,
    `works/${encodeURIComponent(id)}`,
    new URLSearchParams(language ? { lang: language } : {}),
    'work',
  )
  if (!book.airmetaId) throw new BookProviderError('Book not found', 404)
  const canonical = airMetaKey('book', book.airmetaId)
  const rating = book.rating
  const editions = book.editions.map(({ key, title, year, isbn13, language }) => ({
    mediaKey: buildMediaKey({ provider: 'openlibrary', resourceType: 'edition', id: key }),
    openLibraryId: key,
    title,
    publishYear: year,
    languages: language ? [language] : [],
    isbnCandidates: isbn13 ? [isbn13] : [],
  }))
  const item = card(book, canonical)
  const doubanId = book.doubanId ?? book.doubanIds?.[0]
  return {
    ...item,
    degraded: book.degraded,
    ...(book.degradedSources !== undefined ? { degradedSources: book.degradedSources } : {}),
    requestedId: book.requestedId,
    idAliases: book.identity?.aliases ?? [],
    authorIds: book.authors?.flatMap(({ airmetaId }) => (airmetaId ? [airmetaId] : [])),
    description: book.description,
    subjects: book.subjects,
    covers: item.coverUrl
      ? [{ url: item.coverUrl, size: 'large', source: book.work ? 'openlibrary' : 'doubanbook' }]
      : [],
    workKey: canonical,
    source: book.work
      ? { provider: 'openlibrary', url: `https://openlibrary.org/works/${book.work}` }
      : doubanId
        ? { provider: 'doubanbook', url: `https://book.douban.com/subject/${doubanId}/` }
        : null,
    editionKey: null,
    editionKeys: editions.map(({ mediaKey }) => mediaKey),
    editions,
    originalTitle: book.originalTitle,
    rating: rating
      ? {
          source: rating.source,
          value: rating.value,
          votes: rating.count,
          scale: rating.source === 'doubanbook' ? 10 : 5,
          url: null,
        }
      : null,
    pageCount: book.pages,
    publisher: book.publisher,
    translators: book.translators,
    series: book.series,
  }
}
