import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/shared/lib/utils'

export function ReaderIconButton({
  label,
  pressed,
  className,
  children,
  ...props
}: ComponentProps<'button'> & { label: string; pressed?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      className={cn(
        'grid size-9 shrink-0 place-items-center rounded-[9px] text-ink-2 hover:bg-glass hover:text-ink aria-pressed:bg-glass aria-pressed:text-ink',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}

export function PageButton({ side, label, onClick }: { side: 'prev' | 'next'; label: string; onClick: () => void }) {
  const Icon = side === 'prev' ? ChevronLeft : ChevronRight
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'absolute top-1/2 grid size-10 -translate-y-1/2 place-items-center rounded-full text-ink-3 transition-colors hover:bg-glass hover:text-ink',
        side === 'prev' ? 'left-1 sm:left-4' : 'right-1 sm:right-4',
      )}
    >
      <Icon className="size-6" />
    </button>
  )
}
