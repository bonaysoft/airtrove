import { ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/shared/lib/utils'

export function Sentence({
  text,
  tokens,
  className,
}: {
  text: string
  tokens: Record<string, ReactNode>
  className?: string
}) {
  const parts = text.split(/\[(\w+)\]/)
  return (
    <p className={cn('text-[15px] text-ink-2 leading-[2.3]', className)}>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: sentence parts are positional
          <span key={index}>{tokens[part] ?? part}</span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: sentence parts are positional
          <span key={index}>{part}</span>
        ),
      )}
    </p>
  )
}

export const tokenClass =
  'relative mx-0.5 inline-flex h-8 items-center rounded-[8px] bg-glass-hover pr-7 pl-2.5 align-middle font-semibold text-[14px] text-ink'

export function Token({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: Array<{ value: string; label: string }>
  onChange: (value: string) => void
}) {
  return (
    <span className={tokenClass}>
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="cursor-pointer appearance-none bg-transparent outline-none focus-visible:underline"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} className="bg-ground-raise text-ink">
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-ink-3" aria-hidden="true" />
    </span>
  )
}
