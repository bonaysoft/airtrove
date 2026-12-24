import {
  LIBRARY_TITLE_ORDER_BY,
  type LibraryResourceInput,
  type LibraryResourceStateInput,
  type LibraryTitleKind,
  type LibraryTitleSort,
  type LibraryTitlesPage,
  type Paged,
  type RecentLibraryTitles,
} from '@shared/types/library'
import type { CalendarEntry, CalendarRange } from '@shared/types/metadata'
import type {
  FavoriteSong,
  LibraryMediaItem,
  LibraryMediaPage,
  LibraryPageInput,
  LibraryStateItem,
  MusicFavoriteTrackInput,
} from '@shared/types/shelf'
import { type ApiPage, apiEveryPage, apiPage, apiRequest, query } from './client'

export async function listLibrary(input: LibraryPageInput): Promise<LibraryMediaPage> {
  const response = await apiRequest<
    ApiPage<LibraryMediaPage['items'][number]> & { pagination: { totalItems: number; totalPages: number } }
  >(
    `/api/library/items${query({
      page: input.page,
      pageSize: input.pageSize,
      language: input.language,
      kind: input.kind && input.kind !== 'all' ? input.kind : undefined,
      status: input.status && input.status !== 'all' ? input.status : undefined,
      onlyInLibrary: input.onlyInLibrary ? 'true' : undefined,
      orderBy: input.orderBy,
    })}`,
    'Failed to load library.',
  )
  return {
    items: response.items,
    page: response.pagination.page,
    pageSize: response.pagination.pageSize,
    totalResults: response.pagination.totalItems,
    totalPages: response.pagination.totalPages,
  }
}

export async function listCalendarEntries(input: CalendarRange & { language: string }) {
  const response = await apiRequest<{ items: CalendarEntry[] }>(
    `/api/library/calendar-entries${query({ from: input.from, to: input.to, language: input.language })}`,
    'Failed to load the calendar.',
  )
  return response.items
}

export const LIBRARY_STATES_PAGE_SIZE = 500

export function listLibraryStates(page: number) {
  return apiRequest<Paged<LibraryStateItem>>(
    `/api/library/states${query({ page, pageSize: LIBRARY_STATES_PAGE_SIZE })}`,
    'Failed to load library states.',
  )
}

export async function saveLibraryResource(input: LibraryResourceStateInput & { language?: string }) {
  return apiRequest<LibraryStateItem>(
    `/api/library/items/${encodeURIComponent(input.mediaKey)}`,
    'Failed to save library item.',
    {
      method: 'PUT',
      body: JSON.stringify({ status: input.status, language: input.language, readingPreview: input.readingPreview }),
    },
  )
}

export async function removeLibraryResource(input: LibraryResourceInput) {
  return apiRequest<void>(
    `/api/library/items/${encodeURIComponent(input.mediaKey)}`,
    'Failed to remove library item.',
    {
      method: 'DELETE',
    },
  )
}

export async function listSavedWorks(kind: 'music' | 'book'): Promise<LibraryMediaItem[]> {
  const saved: LibraryMediaItem[] = []
  for (let page = 1; ; page += 1) {
    const result = await listLibrary({ page, pageSize: 100, kind, status: 'all', orderBy: 'savedAt desc' })
    saved.push(...result.items.filter((item) => item.savedAt !== null))
    if (page >= result.totalPages) return saved
  }
}

export function getFavoriteSongs(): Promise<FavoriteSong[]> {
  return apiEveryPage((page) =>
    apiPage<FavoriteSong>('/api/library/music/favorites', page, 'Failed to load favorite songs.', 500),
  )
}

export async function setFavoriteSong(mediaKey: string, track: MusicFavoriteTrackInput | null) {
  return apiRequest<void>(
    `/api/library/music/favorites/tracks/${encodeURIComponent(mediaKey)}`,
    'Failed to update favorite song.',
    track ? { method: 'PUT', body: JSON.stringify({ track }) } : { method: 'DELETE' },
  )
}

export function getLibraryTitles(input: {
  kind: LibraryTitleKind
  genre?: string
  sort: LibraryTitleSort
  language: string
  page: number
}): Promise<LibraryTitlesPage> {
  return apiRequest<LibraryTitlesPage>(
    `/api/library/titles${query({
      page: input.page,
      pageSize: 40,
      kind: input.kind,
      genre: input.genre,
      orderBy: LIBRARY_TITLE_ORDER_BY[input.sort],
      language: input.language,
    })}`,
    'Failed to load the library.',
  )
}

export function getRecentLibraryTitles(limit: number, language: string): Promise<RecentLibraryTitles> {
  return apiRequest<RecentLibraryTitles>(
    `/api/library/recent-titles${query({ limit, language })}`,
    'Failed to load the library.',
  )
}
