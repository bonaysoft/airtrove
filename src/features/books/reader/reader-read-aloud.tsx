import { Pause, Play, SkipBack, SkipForward, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReadAloudState } from './read-aloud'
import { SPEECH_RATES } from './reader-prefs'

interface ReaderReadAloudProps {
  state: ReadAloudState
  rate: number
  onPlay: () => void
  onPause: () => void
  onSkip: (direction: 1 | -1) => void
  onRate: (rate: number) => void
  onClose: () => void
}

export function ReaderReadAloud({ state, rate, onPlay, onPause, onSkip, onRate, onClose }: ReaderReadAloudProps) {
  const { t } = useTranslation()
  const next = SPEECH_RATES[(SPEECH_RATES.indexOf(rate as (typeof SPEECH_RATES)[number]) + 1) % SPEECH_RATES.length]
  return (
    <div
      role="toolbar"
      aria-label={t('bookReadAloud')}
      className="absolute bottom-12 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full border border-line bg-ground-raise px-2 py-1 shadow-[0_12px_40px_var(--shadow)]"
    >
      <BarButton label={t('bookReadAloudBack')} onClick={() => onSkip(-1)}>
        <SkipBack className="size-4" />
      </BarButton>
      {state === 'playing' ? (
        <BarButton label={t('bookReadAloudPause')} onClick={onPause}>
          <Pause className="size-[18px]" />
        </BarButton>
      ) : (
        <BarButton label={t('bookReadAloudPlay')} onClick={onPlay}>
          <Play className="size-[18px]" />
        </BarButton>
      )}
      <BarButton label={t('bookReadAloudForward')} onClick={() => onSkip(1)}>
        <SkipForward className="size-4" />
      </BarButton>
      <button
        type="button"
        aria-label={t('bookReadAloudRate', { rate })}
        title={t('bookReadAloudRate', { rate })}
        onClick={() => onRate(next)}
        className="h-8 min-w-12 rounded-full px-2 text-[13px] text-ink-2 tabular-nums hover:bg-glass hover:text-ink"
      >
        {rate}×
      </button>
      <BarButton label={t('bookReadAloudStop')} onClick={onClose}>
        <X className="size-4" />
      </BarButton>
    </div>
  )
}

function BarButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid size-8 place-items-center rounded-full text-ink-2 hover:bg-glass hover:text-ink"
    >
      {children}
    </button>
  )
}
