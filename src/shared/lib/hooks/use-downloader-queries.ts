import { useQuery } from '@tanstack/react-query'
import { listDownloaderChoices, listDownloaders } from '@/shared/api'
import { pollUnlessLive } from '@/shared/lib/live'
import { queryKeys } from '@/shared/lib/query-keys'

export function useDownloaders(refetchInterval: number | false = false) {
  return useQuery({
    queryKey: queryKeys.downloaders,
    queryFn: async () => (await listDownloaders()).items,
    refetchInterval: pollUnlessLive(refetchInterval),
  })
}

export function useDownloaderChoices() {
  return useQuery({
    queryKey: queryKeys.downloaderChoices,
    queryFn: async () => (await listDownloaderChoices()).items,
  })
}
