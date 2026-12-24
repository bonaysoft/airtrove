import { useQuery } from '@tanstack/react-query'
import { getAppRuntimeConfig, listIndexers, listMediaSources } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function useAppRuntimeConfig() {
  return useQuery({
    queryKey: queryKeys.appConfig,
    queryFn: getAppRuntimeConfig,
  })
}

export function useIndexers() {
  return useQuery({
    queryKey: queryKeys.indexers,
    queryFn: async () => (await listIndexers()).items,
  })
}

export function useMediaSources() {
  return useQuery({
    queryKey: queryKeys.mediaSources,
    queryFn: async () => (await listMediaSources()).items,
  })
}
