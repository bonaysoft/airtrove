import { parseMediaKey } from '@shared/media-key'
import type { BookAuthorDetails, BookDetails, BookSearchItem, DoubanBookChartItem } from '@shared/types/metadata'
import type { BookDiscover, BookDiscoveryInput } from '@shared/types/views'
import { readChartEntries } from './charts'
import { apiRequest, apiResourcePage, query } from './client'

export async function searchBooks(input: { query: string; page: number; pageSize?: number }) {
  return apiResourcePage<BookSearchItem>(
    `/api/catalog/books${query({ q: input.query, page: input.page, pageSize: input.pageSize })}`,
    'Failed to search books.',
  )
}

export async function discoverBooks(input: BookDiscoveryInput, language?: string) {
  if (input.mode === 'trending') {
    const periods = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }
    return readChartEntries<BookSearchItem>('books-trending', {
      period: periods[input.period],
      language,
      page: input.page,
      pageSize: input.pageSize,
    })
  }
  return apiResourcePage<BookSearchItem>(
    `/api/catalog/books${query({
      subject: input.mode === 'author' ? undefined : input.subject,
      author: input.mode === 'author' ? input.author : undefined,
      language: input.mode === 'subject' ? language : undefined,
      page: input.page,
      pageSize: input.pageSize,
    })}`,
    'Failed to load books.',
  )
}

export type DoubanBookChart = 'top250' | 'new'

export async function readDoubanBookChart(
  chart: DoubanBookChart,
  input: { page: number; pageSize: number; language?: string },
) {
  return readChartEntries<DoubanBookChartItem>(`books-douban-${chart}`, input)
}

export async function getBookDetails(mediaKey: string, language?: string) {
  const key = parseMediaKey(mediaKey)
  return apiRequest<BookDetails>(
    `/api/catalog/${key?.resourceType === 'edition' ? 'book-editions' : 'books'}/${encodeURIComponent(mediaKey)}${query({ language })}`,
    'Failed to load book details.',
  )
}

export async function getBookAuthor(id: string, language?: string) {
  return apiRequest<BookAuthorDetails>(
    `/api/catalog/book-authors/${encodeURIComponent(id)}${query({ language })}`,
    'Failed to load the author.',
  )
}

export async function listBookAuthorWorks(
  id: string,
  input: { page: number; pageSize?: number; includeHeld?: boolean },
) {
  return apiResourcePage<BookSearchItem>(
    `/api/catalog/book-authors/${encodeURIComponent(id)}/works${query({ page: input.page, pageSize: input.pageSize, includeHeld: input.includeHeld ? 'true' : undefined })}`,
    "Failed to load the author's books.",
  )
}

export function getBookDiscover(language?: string) {
  return apiRequest<BookDiscover>(`/api/catalog/books/discover${query({ language })}`, 'Failed to load books.')
}
