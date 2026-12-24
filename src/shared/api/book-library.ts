import { BOOK_LIBRARY_ORDER_BY, type BookLibraryFilter } from '@shared/book-library'
import type { BookFormat, BookProgress, LibraryBook, LibraryBookDetails, Paged } from '@shared/types/library'
import type { RequestSummary } from '@shared/types/requests'
import type { BookAnnotation, BookAnnotationInput, BookAnnotationPatch, BookProgressInput } from '@shared/types/shelf'
import type { Subscription } from '@shared/types/subscriptions'
import { ApiError, apiEveryPage, apiPage, apiRequest, query } from './client'

export const BOOK_LIBRARY_PAGE_SIZE = 40

export type LibraryBooksPage = Paged<LibraryBook> & {
  subjects: string[]
  formatCounts: { all: number; ebook: number; audiobook: number }
}

export function listLibraryBooks(input: Partial<BookLibraryFilter> & { page: number; pageSize?: number }) {
  return apiRequest<LibraryBooksPage>(
    `/api/book-library/books${query({
      page: input.page,
      pageSize: input.pageSize ?? BOOK_LIBRARY_PAGE_SIZE,
      format: input.format,
      state: input.state,
      subject: input.subject,
      orderBy: input.sort ? BOOK_LIBRARY_ORDER_BY[input.sort] : undefined,
    })}`,
    'Failed to load the book library.',
  )
}

export function listAllLibraryBooks(): Promise<LibraryBook[]> {
  return apiEveryPage((page) => listLibraryBooks({ page, pageSize: 100 }))
}

export async function listLibraryBooksByAuthor(authorId: string) {
  const read = (page: number) =>
    apiRequest<Paged<LibraryBook> & { follow: Subscription | null; requests: RequestSummary[] }>(
      `/api/book-library/books${query({ author: authorId, page, pageSize: 100 })}`,
      'Failed to load the book library.',
    )
  const first = await read(1)
  const rest = await apiEveryPage((page) => (page === 1 ? Promise.resolve(first) : read(page)))
  return { follow: first.follow, requests: first.requests, items: rest }
}

export async function getBookPageState(bookKey: string) {
  try {
    return await apiRequest<Partial<LibraryBookDetails> & { requests?: RequestSummary[] }>(
      `/api/book-library/books/${encodeURIComponent(bookKey)}?include=requests`,
      'Failed to load the book.',
    )
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

export async function getLibraryBook(bookKey: string): Promise<LibraryBookDetails | null> {
  try {
    return await apiRequest<LibraryBookDetails>(
      `/api/book-library/books/${encodeURIComponent(bookKey)}`,
      'Failed to load the book.',
    )
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

export async function saveBookProgress(
  bookKey: string,
  format: BookFormat,
  input: BookProgressInput,
): Promise<BookProgress> {
  return apiRequest<BookProgress>(
    `/api/book-library/books/${encodeURIComponent(bookKey)}/progress/${format}`,
    'Failed to save your place in the book.',
    { method: 'PUT', body: JSON.stringify(input) },
  )
}

const ANNOTATIONS_PAGE_SIZE = 100
const annotationsPath = (fileId: string) => `/api/book-library/files/${encodeURIComponent(fileId)}/annotations`

export function listBookAnnotations(fileId: string): Promise<BookAnnotation[]> {
  return apiEveryPage((page) =>
    apiPage<BookAnnotation>(annotationsPath(fileId), page, 'Failed to load your highlights.', ANNOTATIONS_PAGE_SIZE),
  )
}

export async function createBookAnnotation(fileId: string, input: BookAnnotationInput): Promise<BookAnnotation> {
  return apiRequest<BookAnnotation>(annotationsPath(fileId), 'Failed to save the highlight.', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function updateBookAnnotation(
  fileId: string,
  id: string,
  patch: BookAnnotationPatch,
): Promise<BookAnnotation> {
  return apiRequest<BookAnnotation>(
    `${annotationsPath(fileId)}/${encodeURIComponent(id)}`,
    'Failed to save the note.',
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/merge-patch+json' },
      body: JSON.stringify(patch),
    },
  )
}

export async function deleteBookAnnotation(fileId: string, id: string): Promise<void> {
  await apiRequest<void>(`${annotationsPath(fileId)}/${encodeURIComponent(id)}`, 'Failed to remove the highlight.', {
    method: 'DELETE',
  })
}
