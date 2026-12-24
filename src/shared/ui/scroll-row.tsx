import { ChevronLeft, ChevronRight } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/shared/lib/utils'

export function ScrollRow({
  as: Tag = 'div',
  label,
  className,
  children,
}: {
  as?: 'div' | 'ul'
  label?: string
  className?: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLElement | null>(null)
  const [edges, setEdges] = useState({ start: true, end: true })

  const measure = useCallback(() => {
    const el = ref.current
    if (!el) return
    const start = el.scrollLeft <= 4
    const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 4
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    for (const child of Array.from(el.children)) observer.observe(child)
    return () => observer.disconnect()
  }, [measure])

  const page = (direction: 1 | -1) => {
    const el = ref.current
    if (!el) return
    el.scrollBy({ left: direction * el.clientWidth * 0.8, behavior: 'smooth' })
  }

  return (
    <div className="group/row relative">
      <Tag
        ref={(node: HTMLElement | null) => {
          ref.current = node
        }}
        aria-label={label}
        onScroll={measure}
        className={cn(
          'rail-scroller -mx-4 -mt-2 flex snap-x scroll-px-4 overflow-x-auto overscroll-x-contain px-4 pt-2 pb-4 sm:-mx-[56px] sm:scroll-px-[56px] sm:px-[56px]',
          className,
        )}
      >
        {children}
      </Tag>
      <RowArrow side="start" hidden={edges.start} label={t('rowScrollBack')} onClick={() => page(-1)} />
      <RowArrow side="end" hidden={edges.end} label={t('rowScrollForward')} onClick={() => page(1)} />
    </div>
  )
}

function RowArrow({
  side,
  hidden,
  label,
  onClick,
}: {
  side: 'start' | 'end'
  hidden: boolean
  label: string
  onClick: () => void
}) {
  const Icon = side === 'start' ? ChevronLeft : ChevronRight
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      tabIndex={-1}
      onClick={onClick}
      className={cn(
        'absolute top-[calc(50%-2rem)] z-10 hidden size-10 -translate-y-1/2 place-items-center rounded-full bg-ground-raise/95 text-ink opacity-0 shadow-[0_6px_20px_color-mix(in_srgb,var(--shadow)_45%,transparent)] ring-1 ring-line backdrop-blur-xl transition-[opacity,background-color,transform] duration-200 hover:scale-105 hover:bg-ground-raise focus-visible:opacity-100 sm:grid pointer-coarse:hidden',
        side === 'start' ? '-left-[48px]' : '-right-[48px]',
        hidden ? 'pointer-events-none' : 'group-hover/row:opacity-100',
      )}
    >
      <Icon className="size-5" strokeWidth={2.2} aria-hidden="true" />
    </button>
  )
}
