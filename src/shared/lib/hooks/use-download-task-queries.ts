import type { DownloadTaskStatus } from '@shared/types/acquisition'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  deleteDownloadTask,
  getDownloadOverview,
  listDownloadFiles,
  listDownloadTasks,
  pauseDownloadTask,
  resumeDownloadTask,
  retryDownloadTask,
} from '@/shared/api'
import { isLiveConnected } from '@/shared/lib/live'
import { queryKeys } from '@/shared/lib/query-keys'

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

export interface DownloadOverview {
  counts: Partial<Record<DownloadStatusFilterOption, number>>
  activeCount: number | null
  downloadBps: number | null
  storageUploadBps: number | null
}

export function useDownloadOverview(list: { updatedAt: number }): DownloadOverview {
  const queryClient = useQueryClient()
  const overview = useQuery({
    queryKey: queryKeys.downloadOverview,
    queryFn: getDownloadOverview,
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      !isLiveConnected() && (query.state.data?.counts.running ?? 0) > 0 ? pollIntervalMs : false,
  })

  const lastListUpdate = useRef(list.updatedAt)
  useEffect(() => {
    const previous = lastListUpdate.current
    lastListUpdate.current = list.updatedAt
    if (previous === 0 || list.updatedAt === previous || isLiveConnected()) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.downloadOverview })
  }, [list.updatedAt, queryClient])

  const counts: DownloadOverview['counts'] = overview.data?.counts ?? {}
  return {
    counts,
    activeCount: overview.data ? (counts.running ?? 0) : null,
    downloadBps: overview.data?.downloadBps ?? null,
    storageUploadBps: overview.data?.storageUploadBps ?? null,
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
    mutationFn: ({ id, acceptsShortFilm }: { id: string; acceptsShortFilm?: boolean }) =>
      retryDownloadTask(id, acceptsShortFilm ? { acceptsShortFilm } : {}),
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
