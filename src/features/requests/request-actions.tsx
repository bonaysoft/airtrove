import type { RequestSummary } from '@shared/types/requests'
import { LoaderCircle, Play, RotateCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { useSearchRequestNow } from '@/shared/lib/hooks/use-request-queries'
import { cn } from '@/shared/lib/utils'
import { requestPlayHref } from './request-status'

export const requestButtonClass =
  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[9px] px-3 font-medium text-[13px] transition-colors disabled:opacity-50 [&_svg]:size-3.5'
export const requestButtonQuiet = 'bg-glass text-ink hover:bg-glass-hover'
export const requestButtonLight = 'bg-brand text-brand-ink hover:bg-brand/90'

function failed(t: (key: string) => string) {
  return (error: unknown) => toast.error(error instanceof Error ? error.message : t('requestActionFailed'))
}

export function PlayRequestLink({ request, label }: { request: RequestSummary; label?: string }) {
  const { t } = useTranslation()
  return (
    <Link to={requestPlayHref(request)} className={cn(requestButtonClass, requestButtonLight)}>
      <Play className="fill-current" aria-hidden="true" />
      {label ?? t('requestPlay')}
    </Link>
  )
}

export function RetryRequestButton({ request, label }: { request: RequestSummary; label?: string }) {
  const { t } = useTranslation()
  const search = useSearchRequestNow()
  return (
    <button
      type="button"
      className={cn(requestButtonClass, requestButtonQuiet)}
      disabled={search.isPending}
      onClick={() =>
        search.mutate(request.id, { onSuccess: () => toast.success(t('requestSearching')), onError: failed(t) })
      }
    >
      {search.isPending ? <LoaderCircle className="animate-spin" /> : <RotateCw aria-hidden="true" />}
      {label ?? t('requestRetryNow')}
    </button>
  )
}
