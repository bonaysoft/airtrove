import { useQuery } from '@tanstack/react-query'
import { getFulfilmentRules } from '@/shared/api'

export const fulfilmentRulesKey = ['fulfilment-rules'] as const

export function useFulfilmentRules() {
  return useQuery({
    queryKey: fulfilmentRulesKey,
    queryFn: getFulfilmentRules,
    staleTime: 5 * 60_000,
    retry: false,
  })
}
