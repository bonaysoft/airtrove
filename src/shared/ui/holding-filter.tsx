import { useTranslation } from 'react-i18next'
import { cn } from '@/shared/lib/utils'

export type HoldingFilterValue = 'all' | 'held' | 'missing'

export function HoldingFilter({
  value,
  counts,
  onChange,
}: {
  value: HoldingFilterValue
  counts: Record<HoldingFilterValue, number>
  onChange: (value: HoldingFilterValue) => void
}) {
  const { t } = useTranslation()
  return (
    <fieldset className="flex gap-1" aria-label={t('holdingFilter')}>
      {(['all', 'held', 'missing'] as const).map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cn(
            'h-8 rounded-full px-3 font-semibold text-[13px] tabular-nums transition-colors',
            value === option ? 'bg-glass-hover text-ink' : 'text-ink-3 hover:text-ink',
          )}
        >
          {t(`holdingFilter_${option}`)}
          <span className={cn('ml-1.5', value === option ? 'text-ink-2' : 'opacity-70')}>{counts[option]}</span>
        </button>
      ))}
    </fieldset>
  )
}
