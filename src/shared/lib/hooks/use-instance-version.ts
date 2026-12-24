import { useQuery } from '@tanstack/react-query'
import { getInstanceVersion } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function useInstanceVersion(enabled = true) {
  return useQuery({
    queryKey: queryKeys.instanceVersion,
    queryFn: getInstanceVersion,
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  })
}
