import type { RequestListGroup, RequestStatus, RequestSummary } from '@shared/types/requests'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { getTmdbLanguage } from '@/i18n'
import {
  approveRequest,
  createRequest,
  getOwnRequestPolicy,
  listRequests,
  rejectRequest,
  searchRequestNow,
} from '@/lib/api'
import { isLiveConnected } from '@/lib/live'
import { queryKeys } from '@/lib/query-keys'

const pageSize = 30
const pollIntervalMs = 5_000
const terminalDownloadStatuses = new Set(['completed', 'failed', 'canceled'])

export interface RequestFilter {
  status?: RequestStatus
  group?: RequestListGroup
}

export const myRequestTabs = ['active', 'completed', 'rejected'] as const
export type MyRequestTab = (typeof myRequestTabs)[number]

export const myRequestTabFilters: Record<MyRequestTab, RequestFilter> = {
  active: { group: 'active' },
  completed: { status: 'completed' },
  rejected: { status: 'rejected' },
}

export const approvalTabs = ['pending', 'attention', 'all'] as const
export type ApprovalTab = (typeof approvalTabs)[number]

export const approvalTabFilters: Record<ApprovalTab, RequestFilter> = {
  pending: { status: 'pending' },
  attention: { group: 'attention' },
  all: {},
}

function filterKey(filter: RequestFilter): string {
  return filter.group ?? filter.status ?? 'all'
}

export function isRequestDownloadActive(request: RequestSummary) {
  return Boolean(request.download && !terminalDownloadStatuses.has(request.download.status))
}

export function requestProgress(request: RequestSummary): number | null {
  const download = request.download
  if (!download?.totalBytes) return null
  return Math.min(100, Math.round((download.downloadedBytes / download.totalBytes) * 100))
}

export function useRequests(filter: RequestFilter, requestedByUserId?: string, enabled = true) {
  return useInfiniteQuery({
    queryKey: queryKeys.requests.list(filterKey(filter), requestedByUserId),
    enabled,
    queryFn: ({ pageParam }) => listRequests({ ...filter, requestedByUserId, page: pageParam, pageSize }),
    initialPageParam: 1,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.items.length, 0)
      return loaded < lastPage.total ? pages.length + 1 : undefined
    },
    refetchInterval: (query) =>
      !isLiveConnected() && query.state.data?.pages.some((page) => page.items.some(isRequestDownloadActive))
        ? pollIntervalMs
        : false,
    refetchOnWindowFocus: true,
  })
}

export function useRequestCounts<T extends string>(
  filters: Record<T, RequestFilter>,
  requestedByUserId?: string,
): Partial<Record<T, number>> {
  const entries = Object.entries(filters) as Array<[T, RequestFilter]>
  const results = useQueries({
    queries: entries.map(([, filter]) => ({
      queryKey: queryKeys.requests.count(filterKey(filter), requestedByUserId),
      queryFn: () => listRequests({ ...filter, requestedByUserId, page: 1, pageSize: 1 }),
      refetchOnWindowFocus: true,
    })),
  })
  const counts: Partial<Record<T, number>> = {}
  entries.forEach(([tab], index) => {
    const total = results[index]?.data?.total
    if (total !== undefined) counts[tab] = total
  })
  return counts
}

export function usePendingRequestCount(enabled: boolean) {
  const query = useQuery({
    queryKey: queryKeys.requests.count('pending', undefined),
    queryFn: () => listRequests({ status: 'pending', page: 1, pageSize: 1 }),
    enabled,
    refetchOnWindowFocus: true,
  })
  return enabled ? query.data?.total : undefined
}

function useRequestMutation<T, R = unknown>(mutationFn: (input: T) => Promise<R>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSettled: () => {
      for (const queryKey of [
        queryKeys.requests.root,
        queryKeys.downloadTasksRoot,
        queryKeys.library.root,
        ['music', 'library'],
      ]) {
        void queryClient.invalidateQueries({ queryKey })
      }
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.availability.root }),
        queryClient.invalidateQueries({ queryKey: ['music', 'drive', 'page'] }),
      ])
    },
  })
}

export function useCreateRequest() {
  const { i18n } = useTranslation()
  return useRequestMutation((input: Parameters<typeof createRequest>[0]) =>
    createRequest(input, getTmdbLanguage(i18n.language)),
  )
}

export function useCreateSeasonRequests() {
  const { i18n } = useTranslation()
  return useRequestMutation((input: { mediaKey: string; seasons: Array<{ seasonNumber: number }> }) =>
    settleInOrder(input.seasons, (season) =>
      createRequest({ mediaKey: input.mediaKey, seasonNumber: season.seasonNumber }, getTmdbLanguage(i18n.language)),
    ),
  )
}

export function useCreateRequests() {
  const { i18n } = useTranslation()
  return useRequestMutation((items: readonly { mediaKey: string }[]) =>
    settleInOrder(items, (item) => createRequest(item, getTmdbLanguage(i18n.language))),
  )
}

async function settleInOrder<T, R>(items: readonly T[], run: (item: T) => Promise<R>) {
  const results: PromiseSettledResult<R>[] = []
  for (const item of items) {
    try {
      results.push({ status: 'fulfilled', value: await run(item) })
    } catch (reason) {
      results.push({ status: 'rejected', reason })
    }
  }
  return results
}

export function useRequestPolicy(enabled = true) {
  return useQuery({
    queryKey: queryKeys.requests.policy,
    queryFn: getOwnRequestPolicy,
    enabled,
    staleTime: 60_000,
  })
}

export function useSearchRequestNow() {
  return useRequestMutation((id: string) => searchRequestNow(id))
}

export function useApproveRequest() {
  return useRequestMutation((id: string) => approveRequest(id))
}

export function useRejectRequest() {
  return useRequestMutation((input: { id: string; reason: string }) => rejectRequest(input.id, input.reason))
}
