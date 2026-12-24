import { useQuery } from '@tanstack/react-query'
import { getOnboardingStatus } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

// [spec: downloads/tasks/routing/none-set-up-shown]
export function useDownloaderMissing(enabled = true) {
  return useOnboarding(enabled).data?.steps.downloader.done === false
}

export function useOnboarding(enabled = true) {
  return useQuery({
    queryKey: queryKeys.onboarding,
    queryFn: getOnboardingStatus,
    enabled,
    staleTime: 30_000,
    retry: false,
  })
}
