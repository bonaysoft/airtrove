import type { IngestAttempt } from '@shared/types/acquisition'
import type { RequestSummary } from '@shared/types/requests'
import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'
import { dateLocale } from '@/features/requests/request-status'
import { listRequestAttempts } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Skeleton } from '@/shared/ui/skeleton'

// [spec: requests/manual-ingest-attempts]
export function RequestAttemptsDialog({ request, onClose }: { request: RequestSummary; onClose: () => void }) {
  const { t } = useTranslation()
  const attempts = useQuery({
    queryKey: queryKeys.requests.attempts(request.id),
    queryFn: () => listRequestAttempts(request.id),
  })

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('requestAttempts')}</DialogTitle>
          <DialogDescription>{request.title}</DialogDescription>
        </DialogHeader>
        {attempts.isPending ? <Skeleton className="h-24 rounded-[10px]" /> : null}
        {attempts.isError ? (
          <p role="alert" className="text-danger text-sm">
            {t('requestAttemptsFailed')}
          </p>
        ) : null}
        {attempts.data?.length === 0 ? <p className="text-ink-3 text-sm">{t('requestAttemptsEmpty')}</p> : null}
        {attempts.data && attempts.data.length > 0 ? (
          <ol className="grid max-h-[60dvh] gap-2 overflow-y-auto" aria-label={t('requestAttempts')}>
            {attempts.data.map((attempt) => (
              <AttemptRow key={attempt.id} attempt={attempt} />
            ))}
          </ol>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function AttemptRow({ attempt }: { attempt: IngestAttempt }) {
  const { t, i18n } = useTranslation()
  const label = attempt.reason ? t(`attemptReason_${attempt.reason}`) : null
  const reason = label && attempt.detail ? `${label}: ${attempt.detail}` : (label ?? attempt.detail)
  return (
    <li className="rounded-[10px] bg-glass px-3 py-2.5 text-[13px]">
      <div className="flex items-center gap-2">
        <span className="font-semibold text-ink">{t(`requestAttemptKind_${attempt.kind}`)}</span>
        <span
          className={cn(
            'rounded-full px-2 py-0.5 font-medium text-[11px]',
            attempt.status === 'completed'
              ? 'bg-ready/10 text-ready'
              : attempt.status === 'failed'
                ? 'bg-danger/10 text-danger'
                : 'bg-glass-hover text-ink-3',
          )}
        >
          {t(`requestAttemptStatus_${attempt.status}`)}
        </span>
        <span className="ml-auto text-[12px] text-ink-3">
          {dayjs(attempt.createdAt).locale(dateLocale(i18n.language)).fromNow()}
        </span>
      </div>
      <p className="mt-1 break-words text-ink-2">{attempt.releaseTitle}</p>
      {attempt.storageName ? <p className="text-[12px] text-ink-3">{attempt.storageName}</p> : null}
      {reason ? <p className="mt-1 break-words text-danger">{reason}</p> : null}
    </li>
  )
}
