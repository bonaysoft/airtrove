import type { HashCacheSettings } from '@shared/types/platform'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'
import { adminCardClass } from '@/features/admin/admin-ui'
import { getHashCacheSettings, updateHashCacheSettings } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Switch } from '@/shared/ui/switch'

export function HashCacheCard() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const settings = useQuery({ queryKey: queryKeys.hashCache, queryFn: getHashCacheSettings })
  const save = useMutation({
    mutationFn: (isReporting: boolean) => updateHashCacheSettings({ isReporting }),
    onSuccess: (saved) => queryClient.setQueryData<HashCacheSettings>(queryKeys.hashCache, saved),
  })
  const current = settings.data
  return (
    <div className={cn(adminCardClass, 'mt-3.5')}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <label htmlFor="hash-cache-reporting" className="block font-semibold text-[15px] text-ink">
            {t('hashCacheTitle')}
          </label>
          <p id="hash-cache-sent" className="mt-1 max-w-[68ch] text-[13px] text-ink-2 leading-relaxed">
            {t('hashCacheExplained')}
          </p>
        </div>
        <Switch
          id="hash-cache-reporting"
          aria-describedby="hash-cache-sent"
          checked={current?.isReporting ?? false}
          disabled={!current || save.isPending}
          onCheckedChange={(isReporting) => save.mutate(isReporting)}
        />
      </div>
      {current ? (
        <p className="mt-2.5 text-[12px] text-ink-3 leading-normal">{hashCacheState(current, t)}</p>
      ) : settings.isError ? (
        <p className="mt-2.5 text-[12px] text-in-flight leading-normal">{t('hashCacheUnreachable')}</p>
      ) : null}
      {save.isError ? (
        <p role="alert" className="mt-1 text-[12px] text-danger leading-normal">
          {t('hashCacheSaveFailed')}
        </p>
      ) : null}
    </div>
  )
}

function hashCacheState(
  { isReporting, hitsLeft, earningSuspendedUntil }: HashCacheSettings,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  if (!isReporting) return t('hashCacheOff', { count: hitsLeft })
  if (earningSuspendedUntil)
    return t('hashCacheSuspended', {
      count: hitsLeft,
      date: dayjs(earningSuspendedUntil).format(t('requestDayFormat')),
    })
  return t('hashCacheHitsLeft', { count: hitsLeft })
}
