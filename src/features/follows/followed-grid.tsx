import type { Subscription, SubscriptionSubject } from '@shared/types/subscriptions'
import type { UseInfiniteQueryResult } from '@tanstack/react-query'
import { ImageOff, UserRound } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { EmptyList, PosterGridSkeleton } from '@/features/title/films-chrome'
import { cn } from '@/shared/lib/utils'
import { LoadMore } from '@/shared/ui/load-more'
import { FollowControl, followLine } from './follow-control'

export function FollowedGrid({
  subject,
  query,
  label,
  pathOf,
  empty,
  emptyAction,
}: {
  subject: SubscriptionSubject
  query: UseInfiniteQueryResult<{ items: Subscription[]; totalItems: number }>
  label: string
  pathOf: (follow: Subscription) => string
  empty: string
  emptyAction?: ReactNode
}) {
  const { t } = useTranslation()
  if (query.isPending) return <PosterGridSkeleton />
  if (query.error) return <EmptyList>{t('followedFailed')}</EmptyList>
  if (query.data.items.length === 0) return <EmptyList action={emptyAction}>{empty}</EmptyList>
  const person = subject === 'artist' || subject === 'author'
  return (
    <>
      <section
        aria-label={label}
        className="grid grid-cols-2 gap-x-3 gap-y-6 px-4 pt-3 pb-10 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))] sm:gap-x-[18px] sm:gap-y-8 sm:px-[56px] sm:pt-4 sm:pb-14"
      >
        {query.data.items.map((follow) => (
          <article key={follow.id} aria-label={follow.title} className={cn('min-w-0', person && 'text-center')}>
            <Link to={pathOf(follow)} className="group/follow block">
              <FollowImage url={follow.imageUrl} round={person} />
              <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{follow.title}</b>
            </Link>
            {follow.subtitle ? <span className="block truncate text-[13px] text-ink-2">{follow.subtitle}</span> : null}
            <span
              className={cn(
                'mt-0.5 block truncate text-[13px] text-ink-3',
                follow.mode === 'notify' && follow.newCount > 0 && 'font-semibold text-brand',
              )}
            >
              {followLine(follow, t)}
            </span>
            <FollowControl
              subject={subject}
              subjectKey={follow.subjectKey}
              name={follow.title}
              follow={follow}
              look="chip"
            />
          </article>
        ))}
      </section>
      <LoadMore list={query} className="-mt-6 mb-14" />
    </>
  )
}

function FollowImage({ url, round }: { url: string | null; round: boolean }) {
  const [failed, setFailed] = useState(false)
  const frame = cn(
    'block w-full overflow-hidden bg-ground-raise shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)] transition-transform duration-[400ms] ease-out-quint group-hover/follow:-translate-y-1',
    round ? 'aspect-square rounded-full' : 'aspect-[2/3] rounded-lg',
  )
  if (!url || failed) {
    const Icon = round ? UserRound : ImageOff
    return (
      <span className={cn(frame, 'grid place-items-center text-ink-3')}>
        <Icon className="size-1/3" strokeWidth={1.4} aria-hidden="true" />
      </span>
    )
  }
  return (
    <span className={frame}>
      <img
        src={url}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        className="size-full object-cover"
        onError={() => setFailed(true)}
      />
    </span>
  )
}
