import type { MediaKind } from '@shared/types/common'
import type { LibraryTitleKind, LibraryTitleSort } from '@shared/types/library'
import type { MediaDetails, MediaDiscoverInput } from '@shared/types/metadata'
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import {
  discoverMedia,
  getLibraryTitles,
  getMediaDetails,
  getMediaExtras,
  getMediaWatchClickouts,
  getPersonCredits,
  getPopularMedia,
  getRecentLibraryTitles,
  getSeasonDetails,
  getTrendingMedia,
  listMediaGenres,
  nextPage,
  searchMedia,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function useTrendingMedia(language: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.media.trending(language),
    queryFn: async () => (await getTrendingMedia(language)).results,
    enabled: options?.enabled,
  })
}

export function usePopularMedia(kind: MediaKind, language: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.media.popular(kind, language),
    queryFn: async () => (await getPopularMedia(kind, language)).results,
    enabled: options?.enabled,
  })
}

export function useDiscoverMedia(input: Omit<MediaDiscoverInput, 'page'>, options?: { enabled?: boolean }) {
  return useInfiniteQuery({
    queryKey: queryKeys.media.discover(input),
    queryFn: async ({ pageParam }) => discoverMedia({ ...input, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => (lastPage.page < lastPage.totalPages ? lastPage.page + 1 : undefined),
    enabled: options?.enabled,
  })
}

export function useMediaGenres(kind: MediaKind, language: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.media.genres(kind, language),
    queryFn: async () => (await listMediaGenres(kind, language)).items,
    enabled: options?.enabled,
  })
}

export function useMediaSearch(query: string, language: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.media.search(query, language),
    queryFn: async () => (await searchMedia(query, language)).results,
    enabled: query.length > 0 && options?.enabled !== false,
  })
}

export function useMediaDetails(
  kind: MediaKind,
  id: number,
  language: string,
  watchRegion = 'US',
  preview?: MediaDetails,
) {
  const placeholderLanguage = useRef<string | null>(null)
  const query = useQuery({
    queryKey: queryKeys.media.details(kind, id, language, watchRegion),
    queryFn: async () => await getMediaDetails(kind, id, language, watchRegion),
    enabled: Number.isInteger(id) && id > 0,
    placeholderData: (previous, previousQuery) => {
      if (previousQuery?.queryKey[2] === kind && previousQuery.queryKey[3] === id) {
        placeholderLanguage.current = String(previousQuery.queryKey[4] ?? '')
        return previous
      }
      placeholderLanguage.current = preview ? language : null
      return preview
    },
  })
  return { ...query, placeholderLanguage: query.isPlaceholderData ? placeholderLanguage.current : null }
}

export function useMediaExtras(
  kind: MediaKind,
  id: number,
  language: string,
  options?: { enabled?: boolean; context?: string },
) {
  return useQuery({
    queryKey: queryKeys.media.extras(kind, id, language),
    queryFn: async () => await getMediaExtras(kind, id, language, options?.context),
    enabled: Number.isInteger(id) && id > 0 && options?.enabled !== false,
  })
}

export function useSeasonDetails(seriesId: number, seasonNumber: number, language: string) {
  return useQuery({
    queryKey: queryKeys.media.season(seriesId, seasonNumber, language),
    queryFn: async () => await getSeasonDetails(seriesId, seasonNumber, language),
    enabled: Number.isInteger(seriesId) && seriesId > 0 && Number.isInteger(seasonNumber) && seasonNumber >= 0,
  })
}

export function useMediaWatchClickouts(
  kind: MediaKind,
  id: number,
  watchRegion = 'US',
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: queryKeys.media.watchClickouts(kind, id, watchRegion),
    queryFn: async () => getMediaWatchClickouts(kind, id, watchRegion),
    enabled: Number.isInteger(id) && id > 0 && options?.enabled !== false,
    staleTime: 1000 * 60 * 30,
  })
}

export function usePersonCredits(id: number, language: string) {
  return useQuery({
    queryKey: queryKeys.media.personCredits(id, language),
    queryFn: async () => getPersonCredits(id, language),
    enabled: Number.isInteger(id) && id > 0,
  })
}

export function useLibraryTitles(
  input: { kind: LibraryTitleKind; genre?: string; sort: LibraryTitleSort; language: string },
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: queryKeys.library.titles(input),
    queryFn: ({ pageParam }) => getLibraryTitles({ ...input, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    enabled,
    placeholderData: keepPreviousData,
  })
}

export function useRecentLibraryTitles(language: string, limit = 20) {
  return useQuery({
    queryKey: queryKeys.library.recentTitles(limit, language),
    queryFn: () => getRecentLibraryTitles(limit, language),
  })
}
