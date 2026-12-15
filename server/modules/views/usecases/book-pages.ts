import type { DoubanBookList, MetadataReadOptions } from '@server/modules/metadata'
import { getBook, isbnKey, readBookPage } from '@server/modules/metadata'
import type { BookSearchItem, DoubanBookChartItem } from '@shared/types/metadata'
import type { BookDiscoveryInput } from '@shared/types/views'
import type { Deps } from './deps'

export async function readDoubanCover(deps: Deps, url: string): Promise<Response | null> {
  return (await deps.doubanCover?.(url)) ?? null
}

export function searchBooks(
  deps: Deps,
  q: string,
  page: number,
  pageSize: number,
  options?: MetadataReadOptions,
  language?: string,
) {
  return readBookPage(deps, 'works', page, Math.min(pageSize, 40), language ? { q, lang: language } : { q }, options)
}

export function readDoubanBookChart(
  deps: Deps,
  input: { list: DoubanBookList; page: number; pageSize: number; language?: string },
) {
  return readBookPage(
    deps,
    input.list === 'top250' ? 'charts/douban-top250' : 'charts/douban-new',
    input.page,
    Math.min(input.pageSize, 40),
    input.language ? { lang: input.language } : {},
  )
}

export function markHeldBooks(items: BookSearchItem[], heldKeys: ReadonlySet<string>): DoubanBookChartItem[] {
  return items.map((item) => ({ ...item, held: heldKeys.has(item.mediaKey) }))
}

export function discoverBooks(deps: Deps, input: BookDiscoveryInput & { language?: string }) {
  const { mode, subject, author, page, pageSize, period, language } = input
  const path = mode === 'trending' ? 'charts/trending' : 'works'
  const filter: Record<string, string> =
    mode === 'trending'
      ? { period }
      : mode === 'subject'
        ? { subject: subject ?? '' }
        : author
          ? { authorName: author }
          : {}
  if (mode !== 'author' && language) filter.lang = language
  return readBookPage(deps, path, page, Math.min(pageSize, 40), filter)
}

export async function getBookEdition(deps: Deps, isbn: string, language?: string) {
  const book = await getBook(deps, isbnKey(isbn), language)
  const edition = book.editions.find(({ isbnCandidates }) =>
    isbnCandidates.includes(book.requestedId?.startsWith('isbn:') ? book.requestedId.slice(5) : isbn),
  )
  return {
    ...book,
    mediaKey: isbnKey(book.requestedId?.startsWith('isbn:') ? book.requestedId.slice(5) : isbn),
    editionKey: edition?.mediaKey ?? null,
  }
}

export async function listBookEditions(deps: Deps, mediaKey: string, page: number, pageSize: number) {
  return deps.bookProvider.editions(mediaKey, page, pageSize)
}
