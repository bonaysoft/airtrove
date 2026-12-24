import { useSearchParams } from 'react-router'
import type { HoldingFilterValue } from '@/components/holding-filter'

export function useHoldingFilter(): [HoldingFilterValue, (value: HoldingFilterValue) => void] {
  const [searchParams, setSearchParams] = useSearchParams()
  const show = searchParams.get('show')
  const filter: HoldingFilterValue = show === 'held' || show === 'missing' ? show : 'all'
  const setFilter = (value: HoldingFilterValue) =>
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params)
        if (value === 'all') next.delete('show')
        else next.set('show', value)
        return next
      },
      { replace: true, state: { keepScroll: true } },
    )
  return [filter, setFilter]
}
