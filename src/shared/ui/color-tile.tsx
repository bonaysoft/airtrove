import type { LucideIcon } from 'lucide-react'
import { Link } from 'react-router'
import { cn } from '@/shared/lib/utils'

export function ColorTile({ tile, Icon, name, to }: { tile: string; Icon: LucideIcon; name: string; to: string }) {
  return (
    <Link
      to={to}
      data-theme="dark"
      className={cn(
        'group/genre relative isolate block h-[112px] w-[188px] flex-none snap-start overflow-hidden rounded-[12px] p-4 shadow-[0_4px_12px_color-mix(in_srgb,var(--shadow)_22%,transparent)] focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2 sm:h-[124px] sm:w-[208px]',
        tile,
      )}
    >
      <span
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[radial-gradient(120%_90%_at_0%_0%,color-mix(in_srgb,var(--ink)_22%,transparent),transparent_60%),linear-gradient(160deg,transparent_40%,color-mix(in_srgb,var(--shade)_30%,transparent))]"
      />
      <span className="relative block font-bold text-[18px] text-ink leading-tight tracking-[-0.01em] drop-shadow-[0_1px_8px_color-mix(in_srgb,var(--shade)_35%,transparent)]">
        {name}
      </span>
      <Icon
        aria-hidden="true"
        strokeWidth={1.8}
        className="absolute -right-3 -bottom-4 -z-10 size-[84px] rotate-[18deg] text-ink/80 transition-transform duration-500 ease-out-quint group-hover/genre:rotate-[6deg] group-hover/genre:scale-110 sm:size-[92px]"
      />
    </Link>
  )
}
