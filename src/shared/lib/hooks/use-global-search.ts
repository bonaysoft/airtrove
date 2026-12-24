import { SEARCH_PREVIEW_LIMIT, type SearchGroup, type SearchSuccess, searchGroupsFor } from '@shared/global-search'
import { experimental_streamedQuery, useQuery } from '@tanstack/react-query'
import { streamSearch } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function useGlobalSearch(
  query: string,
  language: string,
  scope: 'all' | 'pick',
  visibleScope: SearchGroup | 'all',
) {
  const requested = searchGroupsFor(scope)
  const search = useQuery({
    queryKey: queryKeys.globalSearch(scope, query, language),
    queryFn: experimental_streamedQuery({ streamFn: ({ signal }) => streamSearch(query, scope, language, signal) }),
    enabled: query.length > 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const canEnrich = visibleScope === 'media'
  const preview = search.data?.find((line) => line.group === visibleScope)
  const needsEnrichment =
    scope === 'all' && canEnrich && preview && 'items' in preview && preview.items.length > SEARCH_PREVIEW_LIMIT
  const enriched = useQuery({
    queryKey: [...queryKeys.globalSearch(visibleScope, query, language), 'enrichment'],
    queryFn: experimental_streamedQuery({
      streamFn: ({ signal }) => streamSearch(query, visibleScope, language, signal),
    }),
    enabled: Boolean(query && needsEnrichment),
    staleTime: Infinity,
    retry: false,
  })

  function findResult<G extends SearchGroup>(name: G) {
    const lines =
      needsEnrichment && visibleScope === name && enriched.data?.some((line) => 'items' in line)
        ? enriched.data
        : search.data
    return lines?.find((line): line is Extract<SearchSuccess, { group: G }> => line.group === name && 'items' in line)
  }

  function group<T>(name: SearchGroup, result?: { items: T[]; count: number; degraded?: boolean }) {
    const seen = search.data?.some((line) => line.group === name)
    const failed = requested.includes(name) && !result && Boolean(seen || search.isError)
    return {
      items: result?.items ?? [],
      count: failed ? 0 : result?.count,
      degraded: result?.degraded,
      pending: requested.includes(name) && query.length > 0 && !seen && !search.isError,
      failed,
    }
  }

  return {
    media: group('media', findResult('media')),
    people: group('people', findResult('people')),
    music: group('music', findResult('music')),
    artists: group('artists', findResult('artists')),
    songs: group('songs', findResult('songs')),
    books: group('books', findResult('books')),
  }
}
