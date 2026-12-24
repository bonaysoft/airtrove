import { useTranslation } from 'react-i18next'
import { Button } from '@/shared/ui/button'

export interface PagedList {
  hasNextPage: boolean
  isFetchingNextPage: boolean
  fetchNextPage: () => unknown
}

export function LoadMore({ list, className = 'mt-6' }: { list: PagedList; className?: string }) {
  const { t } = useTranslation()
  if (!list.hasNextPage) return null
  return (
    <div className={`${className} flex justify-center`}>
      <Button variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
        {t('loadMore')}
      </Button>
    </div>
  )
}
