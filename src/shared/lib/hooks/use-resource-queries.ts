import { parseMediaKey } from '@shared/media-key'
import type { BookDetails, MusicAlbumDetails } from '@shared/types/metadata'
import type { BookDiscoveryInput } from '@shared/types/views'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { getTmdbLanguage } from '@/app/i18n'
import {
  albumDetails,
  type DoubanBookChart,
  discoverBooks,
  getBookAuthor,
  getBookDetails,
  getMusicAlbum,
  getMusicAlbumDetails,
  listBookAuthorWorks,
  type MusicChartId,
  readDoubanBookChart,
  readMusicChart,
  searchBooks,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function useBookSearch(
  query: string,
  discovery: Omit<BookDiscoveryInput, 'page'>,
  options?: { enabled?: boolean },
) {
  const { i18n } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  return useInfiniteQuery({
    queryKey: query ? queryKeys.books.search(query) : [...queryKeys.books.discover(discovery), language],
    queryFn: async ({ pageParam }) =>
      query ? searchBooks({ query, page: pageParam }) : discoverBooks({ ...discovery, page: pageParam }, language),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => (lastPage.page < lastPage.totalPages ? lastPage.page + 1 : undefined),
    enabled: options?.enabled !== false,
  })
}

export function useDoubanBookChart(chart: DoubanBookChart, pageSize: number, options?: { enabled?: boolean }) {
  const { i18n } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  return useInfiniteQuery({
    queryKey: [...queryKeys.books.douban(chart, pageSize), language],
    queryFn: async ({ pageParam }) => readDoubanBookChart(chart, { page: pageParam, pageSize, language }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => (lastPage.page < lastPage.totalPages ? lastPage.page + 1 : undefined),
    enabled: options?.enabled !== false,
    retry: false,
  })
}

export function useBookDetails(mediaKey: string, options?: { enabled?: boolean; preview?: BookDetails }) {
  const { i18n } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  const client = useQueryClient()
  return useQuery({
    queryKey: [...queryKeys.books.details(mediaKey), language],
    queryFn: async () => {
      const book = await getBookDetails(mediaKey, language)
      if (book.mediaKey !== mediaKey) client.setQueryData([...queryKeys.books.details(book.mediaKey), language], book)
      return book
    },
    enabled: mediaKey.length > 0 && options?.enabled !== false,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === mediaKey ? previous : options?.preview,
    structuralSharing: false,
  })
}

export function useBookAuthor(id: string) {
  const { i18n } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  const client = useQueryClient()
  return useQuery({
    queryKey: [...queryKeys.books.author(id), language],
    queryFn: async () => {
      const author = await getBookAuthor(id, language)
      if (author.id !== id) client.setQueryData([...queryKeys.books.author(author.id), language], author)
      return author
    },
    enabled: id.length > 0,
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[2] === id ? previous : undefined),
  })
}

export function useBookAuthorWorks(id: string | null, pageSize = 24, includeHeld = false) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.books.authorWorks(id ?? '', pageSize), includeHeld],
    queryFn: async ({ pageParam }) => listBookAuthorWorks(id ?? '', { page: pageParam, pageSize, includeHeld }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => (lastPage.page < lastPage.totalPages ? lastPage.page + 1 : undefined),
    enabled: Boolean(id),
  })
}

export function useMusicChart(
  chartId: MusicChartId,
  input: { genre?: number; country?: string; pageSize: number },
  options?: { enabled?: boolean },
) {
  return useInfiniteQuery({
    queryKey: queryKeys.music.chart(chartId, input),
    queryFn: async ({ pageParam }) => readMusicChart(chartId, { ...input, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => (lastPage.page < lastPage.totalPages ? lastPage.page + 1 : undefined),
    enabled: options?.enabled !== false,
  })
}

export function useMusicAlbumDetails(mediaKey: string, options?: { enabled?: boolean; includeRelated?: boolean }) {
  return useQuery({
    queryKey: [...queryKeys.music.details(mediaKey), options?.includeRelated ?? false],
    queryFn: async () => await getMusicAlbumDetails(mediaKey, options?.includeRelated),
    enabled: mediaKey.length > 0 && options?.enabled !== false,
  })
}

export type AlbumTracksState = 'loading' | 'ready' | 'failed'

export function useMusicAlbumPage(mediaKey: string): {
  album: MusicAlbumDetails | null
  isPending: boolean
  error: unknown
  tracks: AlbumTracksState
  retryTracks: () => void
} {
  const isEdition = parseMediaKey(mediaKey)?.resourceType === 'release'
  const edition = useMusicAlbumDetails(mediaKey, { enabled: isEdition, includeRelated: true })
  const album = useQuery({
    queryKey: queryKeys.music.album(mediaKey),
    queryFn: async () => await getMusicAlbum(mediaKey),
    enabled: !isEdition && mediaKey.length > 0,
  })
  const header = album.data
  const details = useMemo(() => (header ? albumDetails(header, header.preferredEdition) : null), [header])
  if (isEdition) {
    return {
      album: edition.data ?? null,
      isPending: edition.isPending,
      error: edition.error,
      tracks: 'ready',
      retryTracks: () => undefined,
    }
  }
  return {
    album: details,
    isPending: album.isPending,
    error: album.error,
    tracks: header?.degraded && !header.preferredEdition ? 'failed' : 'ready',
    retryTracks: () => void album.refetch(),
  }
}
