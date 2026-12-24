import { bookAddress } from '@shared/book-address'
import type { BookFormat, LibraryBook } from '@shared/types/library'
import type { BookAuthorRef } from '@shared/types/metadata'

function bookBase(mediaKey: string): string {
  const address = bookAddress(mediaKey)
  return address ? `/books/${address}` : '/books'
}

export function authorPath(id: string): string {
  return `/books/authors/${encodeURIComponent(id)}`
}

export function leadAuthor(book: { authors: string[]; authorRefs?: BookAuthorRef[] }): {
  author: string | null
  authorId: string | null
} {
  const ref = book.authorRefs?.[0]
  return ref ? { author: ref.name, authorId: ref.id } : { author: book.authors[0] ?? null, authorId: null }
}

export function bookPath(mediaKey: string, format?: BookFormat): string {
  const path = bookBase(mediaKey)
  return format === 'audiobook' ? `${path}?f=audio` : path
}

export function readerPath(mediaKey: string, fileId?: string): string {
  const path = `${bookBase(mediaKey)}/read`
  return fileId ? `${path}?file=${encodeURIComponent(fileId)}` : path
}

export function formatLongClock(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const rest = String(whole % 60).padStart(2, '0')
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) {
    const value = bytes / 1024 ** 2
    return `${value >= 100 ? Math.round(value) : value.toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export function progressPercent(book: Pick<LibraryBook, 'progress'>, format: BookFormat): number | null {
  const progress = book.progress.find((item) => item.format === format)
  return progress ? Math.round(progress.fraction * 100) : null
}

export function lastFormat(book: Pick<LibraryBook, 'progress' | 'formats'>): BookFormat {
  const [latest] = [...book.progress]
    .filter((item) => book.formats.includes(item.format))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return latest?.format ?? book.formats[0] ?? 'ebook'
}

export function isFinished(book: Pick<LibraryBook, 'progress'>, format: BookFormat): boolean {
  const progress = book.progress.find((item) => item.format === format)
  return Boolean(progress && progress.fraction >= 0.98)
}
