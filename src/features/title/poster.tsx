import type { MediaSearchItem } from '@shared/types/metadata'
import { Star } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { CardSaveMark, mediaResource } from '@/features/title/save-mark'
import { cn } from '@/shared/lib/utils'
import { ScrollRow } from '@/shared/ui/scroll-row'

export function titlePath(item: Pick<MediaSearchItem, 'kind' | 'id'>): string {
  return item.kind === 'movie' ? `/movies/${item.id}` : `/series/${item.id}`
}

export function Poster({ item, sub, className }: { item: MediaSearchItem; sub?: string; className?: string }) {
  return (
    <div className={cn('group/card group/poster relative w-[168px] flex-none snap-start', className)}>
      <Link to={titlePath(item)} state={{ media: item }} className="block focus-visible:outline-none">
        <div
          data-theme="dark"
          className="relative aspect-[2/3] overflow-hidden rounded-[10px] bg-ground-raise shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)] transition-transform duration-300 ease-out-quint group-hover/poster:-translate-y-1 group-has-[a:focus-visible]/poster:outline-2 group-has-[a:focus-visible]/poster:outline-brand"
        >
          {item.posterUrl ? (
            <img src={item.posterUrl} alt="" loading="lazy" className="size-full object-cover" />
          ) : null}
          {item.rating ? (
            <span className="absolute right-0 bottom-0 inline-flex items-center gap-1 rounded-tl-md bg-shade/60 px-2 py-1 font-semibold text-[12px] text-ink tabular-nums backdrop-blur-sm">
              <Star className="size-3 fill-in-flight text-in-flight" aria-hidden="true" />
              {item.rating.toFixed(1)}
            </span>
          ) : null}
        </div>
        <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{item.title}</b>
        <span className="mt-0.5 block truncate text-[13px] text-ink-3 tabular-nums">{sub ?? item.releaseYear}</span>
      </Link>
      <CardSaveMark item={mediaResource(item)} />
    </div>
  )
}

export function Rail({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="px-4 pt-10 sm:px-[56px]">
      <div className="mb-4 flex items-baseline justify-between gap-4">
        <h2 className="font-bold text-[20px] text-ink tracking-[-0.01em]">{title}</h2>
        {action}
      </div>
      <ScrollRow className="gap-5">{children}</ScrollRow>
    </section>
  )
}
