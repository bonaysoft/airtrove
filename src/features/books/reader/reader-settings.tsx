import { ALargeSmall, Minus, Plus } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/shared/ui/popover'
import { ToggleGroup, ToggleGroupItem } from '@/shared/ui/toggle-group'
import { FONT_SIZES, LINE_HEIGHTS, type ReaderPrefs } from './reader-prefs'

interface ReaderSettingsProps {
  prefs: ReaderPrefs
  onChange: (change: Partial<ReaderPrefs>) => void
}

export function ReaderSettings({ prefs, onChange }: ReaderSettingsProps) {
  const { t } = useTranslation()
  const size = FONT_SIZES.indexOf(prefs.fontSize as (typeof FONT_SIZES)[number])
  const lineLabels = [t('bookLineCompact'), t('bookLineNormal'), t('bookLineRelaxed')]
  return (
    <Popover>
      <PopoverTrigger
        aria-label={t('bookReadingSettings')}
        title={t('bookReadingSettings')}
        className="grid size-9 shrink-0 place-items-center rounded-[9px] text-ink-2 hover:bg-glass hover:text-ink data-popup-open:bg-glass data-popup-open:text-ink"
      >
        <ALargeSmall className="size-[19px]" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-4 bg-ground-raise p-4">
        <PopoverTitle className="font-semibold text-[14px] text-ink">{t('bookReadingSettings')}</PopoverTitle>
        <Row label={t('bookTextSize')}>
          <div className="flex items-center gap-1">
            <StepButton
              label={t('bookSmallerText')}
              disabled={size <= 0}
              onClick={() => onChange({ fontSize: FONT_SIZES[Math.max(0, size - 1)] })}
            >
              <Minus className="size-4" />
            </StepButton>
            <span className="w-12 text-center text-[13px] text-ink tabular-nums" data-testid="reader-text-size">
              {prefs.fontSize}%
            </span>
            <StepButton
              label={t('bookLargerText')}
              disabled={size >= FONT_SIZES.length - 1}
              onClick={() => onChange({ fontSize: FONT_SIZES[Math.min(FONT_SIZES.length - 1, size + 1)] })}
            >
              <Plus className="size-4" />
            </StepButton>
          </div>
        </Row>
        <Row label={t('bookLineSpacing')}>
          <Choice
            label={t('bookLineSpacing')}
            value={String(prefs.lineHeight)}
            options={LINE_HEIGHTS.map((height, index) => [String(height), lineLabels[index]])}
            onChange={(value) => onChange({ lineHeight: Number(value) })}
          />
        </Row>
        <Row label={t('bookFont')}>
          <Choice
            label={t('bookFont')}
            value={prefs.font}
            options={[
              ['book', t('bookFontOriginal')],
              ['serif', t('bookFontSerif')],
              ['sans', t('bookFontSans')],
            ]}
            onChange={(value) => onChange({ font: value as ReaderPrefs['font'] })}
          />
        </Row>
        <Row label={t('bookLayout')}>
          <Choice
            label={t('bookLayout')}
            value={prefs.flow}
            options={[
              ['paginated', t('bookLayoutPaginated')],
              ['scrolled', t('bookLayoutScrolled')],
            ]}
            onChange={(value) => onChange({ flow: value as ReaderPrefs['flow'] })}
          />
        </Row>
      </PopoverContent>
    </Popover>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-[13px] text-ink-2">{label}</span>
      {children}
    </div>
  )
}

function StepButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-8 place-items-center rounded-lg bg-glass text-ink-2 hover:text-ink disabled:opacity-40"
    >
      {children}
    </button>
  )
}

function Choice({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: Array<[string, string]>
  onChange: (value: string) => void
}) {
  return (
    <ToggleGroup
      aria-label={label}
      variant="outline"
      size="sm"
      spacing={0}
      value={[value]}
      onValueChange={(next) => {
        if (next[0]) onChange(next[0])
      }}
    >
      {options.map(([option, text]) => (
        <ToggleGroupItem key={option} value={option} className="px-2.5 text-[12px]">
          {text}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
