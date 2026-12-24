import { downloadTaskGroup } from '@shared/download-task-groups'
import type { AdminDownloadTask, AdminDownloadTaskPage } from '@shared/types/acquisition'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  cancelDownloadTask,
  deleteDownloadTask,
  getNodeTask,
  listNodeTasks,
  type NodeTaskFilter,
  pauseDownloadTask,
  resumeDownloadTask,
  retryDownloadTask,
} from '@/shared/api'
import { isLiveConnected } from '@/shared/lib/live'
import { queryKeys } from '@/shared/lib/query-keys'

const PAGE_SIZE = 30
const MAX_PAGE_SIZE = 50
const POLL_MS = 5_000

const isLive = (task: Pick<AdminDownloadTask, 'status'>) => {
  const group = downloadTaskGroup(task.status)
  return group === 'active' || group === 'queued'
}
const anyLive = (pages: AdminDownloadTaskPage[] | undefined) => Boolean(pages?.some((page) => page.items.some(isLive)))

export function useNodeTasks(filter: NodeTaskFilter) {
  return useInfiniteQuery({
    queryKey: queryKeys.nodeTasks.list(filter),
    queryFn: ({ pageParam }) => listNodeTasks({ ...filter, page: pageParam, pageSize: PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.items.length, 0)
      return loaded < lastPage.pagination.totalItems ? lastPage.pagination.page + 1 : undefined
    },
    refetchInterval: (query) => (!isLiveConnected() && anyLive(query.state.data?.pages) ? POLL_MS : false),
    refetchOnWindowFocus: true,
  })
}

export function useRunningNodeTasks(poll = true) {
  return useQuery({
    queryKey: queryKeys.nodeTasks.list({ group: 'active', pageSize: MAX_PAGE_SIZE }),
    queryFn: () => listNodeTasks({ group: 'active', page: 1, pageSize: MAX_PAGE_SIZE }),
    refetchInterval: (query) =>
      poll && !isLiveConnected() && (query.state.data?.items.length ?? 0) > 0 ? POLL_MS : false,
    refetchOnWindowFocus: true,
  })
}

export function useNodeTask(id: string | null) {
  return useQuery({
    queryKey: queryKeys.nodeTasks.detail(id ?? ''),
    queryFn: () => getNodeTask(id ?? ''),
    enabled: id !== null,
    refetchInterval: (query) => (!isLiveConnected() && query.state.data && isLive(query.state.data) ? POLL_MS : false),
  })
}

function useTaskMutation(mutationFn: (id: string) => Promise<unknown>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.nodeTasks.root }),
        queryClient.invalidateQueries({ queryKey: queryKeys.downloaders }),
        queryClient.invalidateQueries({ queryKey: queryKeys.downloadTasksRoot }),
      ])
    },
  })
}

export function useCancelNodeTask() {
  return useTaskMutation(cancelDownloadTask)
}

export function usePauseNodeTask() {
  return useTaskMutation(pauseDownloadTask)
}

export function useResumeNodeTask() {
  return useTaskMutation(resumeDownloadTask)
}

export function useRetryNodeTask() {
  return useTaskMutation(retryDownloadTask)
}

export function useRemoveNodeTask() {
  return useTaskMutation(deleteDownloadTask)
}
