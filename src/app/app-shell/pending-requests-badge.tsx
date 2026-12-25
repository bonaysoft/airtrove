import { useTranslation } from 'react-i18next'
import { useAuth } from '@/app/providers/auth'
import { usePendingRequestCount } from '@/shared/lib/hooks/use-request-queries'

export function PendingRequestsBadge() {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const count = usePendingRequestCount(isAdmin)
  if (!count) return null
  return (
    <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-ink px-1.5 font-bold text-[12px] text-ground tabular-nums">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{t('requestsPendingBadge', { count })}</span>
    </span>
  )
}
