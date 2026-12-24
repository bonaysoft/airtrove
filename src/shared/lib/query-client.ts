import { QueryClient } from '@tanstack/react-query'
import { ApiError } from '@/shared/api/client'

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && !(error instanceof ApiError)
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      retry: shouldRetryQuery,
    },
  },
})
