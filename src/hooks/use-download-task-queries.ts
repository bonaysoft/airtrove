import type { DownloadPage, DownloadTaskStatus } from '@shared/types/acquisition'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  deleteDownloadTask,
  listDownloadFiles,
  listDownloadTasks,
  pauseDownloadTask,
  resumeDownloadTask,
  retryDownloadTask,
} from '@/lib/api'
import { isLiveConnected } from '@/lib/live'
import { queryKeys } from '@/lib/query-keys'

export type DownloadStatusFilter = 'all' | DownloadTaskStatus
export const downloadStatusFilters = ['all', 'running', 'paused', 'completed', 'failed', 'canceled'] as const
const pageSize = 20
const pollIntervalMs = 5_000
const maxPageSize = 50

export function useDownloadTasks(status: DownloadStatusFilter, language?: string) {
  return useInfiniteQuery({
    queryKey: queryKeys.downloadTasks(status, language),
    queryFn: async ({ pageParam }) =>
      listDownloadTasks({
        status: status === 'all' ? undefined : status,
        page: pageParam,
        pageSize,
        include: language ? 'work' : undefined,
        language,
      }),
    initialPageParam: 1,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.items.length, 0)
      return loaded < lastPage.total ? lastPage.page + 1 : undefined
    },
    refetchInterval: (query) => {
      const pages = query.state.data?.pages
      return !isLiveConnected() && pages?.some((page) => page.items.some((item) => item.pollingRequired))
        ? pollIntervalMs
        : false
    },
    refetchOnWindowFocus: true,
  })
}

export type DownloadStatusFilterOption = (typeof downloadStatusFilters)[number]

function overviewQuery(status: DownloadStatusFilterOption) {
  return {
    queryKey: queryKeys.downloadOverview(status),
    queryFn: () =>
      listDownloadTasks({
        status: status === 'all' ? undefined : status,
        page: 1,
        pageSize: status === 'running' ? maxPageSize : 1,
      }),
    refetchOnWindowFocus: true,
  }
}

const needsPolling = (page: DownloadPage | undefined) =>
  !isLiveConnected() && Boolean(page?.items.some((task) => task.pollingRequired))

export function useRunningDownloads() {
  return useQuery({
    ...overviewQuery('running'),
    refetchInterval: (query) => (needsPolling(query.state.data) ? pollIntervalMs : false),
  })
}

export interface DownloadOverview {
  counts: Partial<Record<DownloadStatusFilterOption, number>>
  activeCount: number | null
  downloadBps: number | null
}

export function useDownloadOverview(list: { polling: boolean; updatedAt: number }): DownloadOverview {
  const queryClient = useQueryClient()
  const runningPage = queryClient.getQueryData<DownloadPage>(queryKeys.downloadOverview('running'))
  const runningNeedsPolling = needsPolling(runningPage)
  const results = useQueries({
    queries: downloadStatusFilters.map((status) => ({
      ...overviewQuery(status),
      refetchInterval: !list.polling && runningNeedsPolling ? pollIntervalMs : (false as const),
    })),
  })

  const lastListUpdate = useRef(list.updatedAt)
  useEffect(() => {
    const previous = lastListUpdate.current
    lastListUpdate.current = list.updatedAt
    if (previous === 0 || list.updatedAt === previous || isLiveConnected()) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.downloadOverviewRoot })
  }, [list.updatedAt, queryClient])

  const counts: DownloadOverview['counts'] = {}
  downloadStatusFilters.forEach((status, index) => {
    const total = results[index]?.data?.total
    if (total !== undefined) counts[status] = total
  })
  const running = results[downloadStatusFilters.indexOf('running')]?.data

  return {
    counts,
    activeCount: running ? running.total : null,
    downloadBps: running ? running.items.reduce((sum, task) => sum + task.downloadBps, 0) : null,
  }
}

export function useClearCompletedDownloads() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async () => {
      let removed = 0
      for (;;) {
        const page = await listDownloadTasks({ status: 'completed', page: 1, pageSize: maxPageSize })
        if (page.items.length === 0) return removed
        for (const task of page.items) {
          await deleteDownloadTask(task.id)
          removed += 1
        }
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.downloadTasksRoot }),
  })
}

export function useRetryDownload() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => retryDownloadTask(id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.downloadTasksRoot }),
  })
}

export function usePauseDownload() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, paused }: { id: string; paused: boolean }) =>
      paused ? pauseDownloadTask(id) : resumeDownloadTask(id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.downloadTasksRoot }),
  })
}

export function useRemoveDownload() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => deleteDownloadTask(id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.downloadTasksRoot }),
  })
}

export function useDownloadFiles(id: string | null) {
  return useQuery({
    queryKey: queryKeys.downloadFiles(id ?? ''),
    queryFn: () => listDownloadFiles(id ?? ''),
    enabled: id !== null,
    refetchInterval: (query) => (isLiveConnected() || query.state.data?.length ? false : 2_000),
  })
}
