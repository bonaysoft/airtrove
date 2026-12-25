import { buildTmdbMediaKey } from '@shared/media-key'
import type { MediaPerson, PersonCredit } from '@shared/types/metadata'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams, useSearchParams } from 'react-router'
import { getTmdbLanguage } from '@/app/i18n'
import { mediaFailureMessage } from '@/features/requests/request-status'
import {
  EmptyList,
  FilterBar,
  FilterMenu,
  FilterToggle,
  GridPoster,
  PosterGrid,
  PosterGridSkeleton,
  Segments,
} from '@/features/title/films-chrome'
import { TopBar } from '@/routes/title-page'
import { useTitlesAvailability } from '@/shared/lib/hooks/use-availability-queries'
import { usePersonCredits } from '@/shared/lib/hooks/use-media-queries'
import {
  defaultPersonTab,
  departmentLabel,
  type PersonCreditSort,
  type PersonCreditTab,
  sortPersonCredits,
  splitPersonCredits,
} from '@/shared/lib/people'
import { Skeleton } from '@/shared/ui/skeleton'

export function PersonCreditsPage() {
  const { id } = useParams()
  const { i18n, t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const personId = Number(id)
  const credits = usePersonCredits(personId, getTmdbLanguage(i18n.language))
  const person = credits.data?.person ?? null
  const split = useMemo(() => splitPersonCredits(credits.data?.credits ?? []), [credits.data])
  const keys = useMemo(
    () => (credits.data?.credits ?? []).map((credit) => buildTmdbMediaKey(credit.media.kind, credit.media.id)),
    [credits.data],
  )
  const availability = useTitlesAvailability(keys)
  const held = (credit: PersonCredit) =>
    availability.data?.get(buildTmdbMediaKey(credit.media.kind, credit.media.id))?.state === 'available'

  const requestedTab = params.get('tab')
  const tab: PersonCreditTab =
    requestedTab === 'directed' || requestedTab === 'acted'
      ? requestedTab
      : defaultPersonTab(person?.knownForDepartment ?? null, split)
  const onlyInLibrary = params.get('in') === '1'
  const sort: PersonCreditSort = params.get('sort') === 'popular' ? 'popular' : 'year'

  function update(key: string, value: string | null) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )
  }

  if (!Number.isInteger(personId) || personId <= 0) {
    return (
      <div className="relative min-h-svh">
        <TopBar />
        <EmptyList>{t('invalidPersonRoute')}</EmptyList>
      </div>
    )
  }

  if (credits.isError) {
    return (
      <div className="relative min-h-svh">
        <TopBar />
        <EmptyList>{mediaFailureMessage(credits.error, t) ?? t('unableToLoadPersonCredits')}</EmptyList>
      </div>
    )
  }

  const heldCount = new Set(
    (credits.data?.credits ?? []).filter(held).map((credit) => buildTmdbMediaKey(credit.media.kind, credit.media.id)),
  ).size
  const listed = sortPersonCredits(split[tab], sort).filter((credit) => !onlyInLibrary || held(credit))
  const pending = credits.isPending || (onlyInLibrary && availability.isPending)

  return (
    <div className="relative min-h-svh pb-10">
      <TopBar />
      {person ? (
        <PersonHeader
          person={person}
          stats={[
            { label: t('personStatDirected'), value: split.directed.length },
            { label: t('personStatInLibrary'), value: availability.data ? heldCount : null },
            { label: t('personStatActed'), value: split.acted.length },
          ]}
        />
      ) : (
        <PersonHeaderSkeleton />
      )}
      <FilterBar>
        <Segments
          label={t('personCredits')}
          value={tab}
          options={[
            { value: 'directed', label: t('personTabDirected'), count: split.directed.length },
            { value: 'acted', label: t('personTabActed'), count: split.acted.length },
          ]}
          onChange={(value) => update('tab', value)}
        />
        <FilterToggle
          label={t('personOnlyInLibrary')}
          pressed={onlyInLibrary}
          onChange={(pressed) => update('in', pressed ? '1' : null)}
        />
        <FilterMenu
          label={t('sort')}
          value={sort}
          options={[
            { value: 'year', label: t('personSortYear') },
            { value: 'popular', label: t('personSortPopular') },
          ]}
          onChange={(value) => update('sort', value === 'year' ? null : value)}
        />
      </FilterBar>
      {pending ? <PosterGridSkeleton /> : null}
      {!pending && listed.length === 0 ? (
        <EmptyList>
          {onlyInLibrary && split[tab].length > 0
            ? t('personNoneInLibrary')
            : tab === 'directed'
              ? t('personNoDirected')
              : t('noPersonCredits')}
        </EmptyList>
      ) : null}
      {!pending && listed.length > 0 ? (
        <PosterGrid label={tab === 'directed' ? t('personTabDirected') : t('personTabActed')}>
          {listed.map((credit) => (
            <GridPoster
              key={`${credit.media.kind}:${credit.media.id}`}
              item={credit.media}
              sub={tab === 'acted' && credit.role ? credit.role : (credit.media.releaseYear ?? undefined)}
            />
          ))}
        </PosterGrid>
      ) : null}
    </div>
  )
}

function PersonHeader({
  person,
  stats,
}: {
  person: MediaPerson
  stats: Array<{ label: string; value: number | null }>
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const facts = [
    departmentLabel(person.knownForDepartment, t),
    person.birthday ? t('personBornYear', { year: person.birthday.slice(0, 4) }) : null,
    person.deathday ? t('personDiedYear', { year: person.deathday.slice(0, 4) }) : null,
    person.placeOfBirth,
  ].filter((fact): fact is string => Boolean(fact))
  const bio = person.biography ?? t('noPersonBiography')
  return (
    <header className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-5 gap-y-4 px-4 pt-[calc(5rem+var(--safe-top))] sm:grid-cols-[220px_minmax(0,1fr)] sm:gap-x-10 sm:px-[56px] sm:pt-[calc(6rem+var(--safe-top))] lg:max-w-[1200px]">
      <div
        data-theme="dark"
        className="row-span-1 aspect-[2/3] overflow-hidden rounded-[10px] bg-ground-raise shadow-[0_18px_40px_color-mix(in_srgb,var(--shadow)_50%,transparent)] sm:row-span-2 sm:rounded-[14px]"
      >
        {person.portraitUrl ? (
          <img src={person.portraitUrl} alt={person.name} className="size-full object-cover" />
        ) : null}
      </div>
      <div className="min-w-0 self-center sm:self-start">
        <h1 className="font-bold text-[28px] text-ink leading-tight tracking-[-0.02em] sm:mt-2 sm:text-[40px]">
          {person.name}
        </h1>
        {facts.length ? (
          <div className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 text-[14px] text-ink-2 tabular-nums sm:text-[15px]">
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
        <p
          className={
            expanded
              ? 'max-w-[68ch] whitespace-pre-line text-[15px] text-ink-2 leading-[1.7] sm:text-[16px]'
              : 'line-clamp-4 max-w-[68ch] whitespace-pre-line text-[15px] text-ink-2 leading-[1.7] sm:text-[16px]'
          }
        >
          {bio}
        </p>
        {person.biography && person.biography.length > 180 ? (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="mt-1.5 font-semibold text-[14px] text-ink hover:underline"
          >
            {expanded ? t('showLess') : t('personBioExpand')}
          </button>
        ) : null}
        <dl className="mt-5 flex gap-7 tabular-nums">
          {stats.map((stat) => (
            <div key={stat.label} className="flex flex-col-reverse">
              <dt className="text-[13px] text-ink-3">{stat.label}</dt>
              <dd className="font-bold text-[22px] text-ink">{stat.value ?? '–'}</dd>
            </div>
          ))}
        </dl>
      </div>
    </header>
  )
}

function PersonHeaderSkeleton() {
  return (
    <div className="grid grid-cols-[112px_minmax(0,1fr)] gap-5 px-4 pt-[calc(5rem+var(--safe-top))] sm:grid-cols-[220px_minmax(0,1fr)] sm:gap-10 sm:px-[56px] sm:pt-[calc(6rem+var(--safe-top))]">
      <Skeleton className="aspect-[2/3] rounded-[14px] bg-glass" />
      <div className="flex flex-col gap-3 pt-2">
        <Skeleton className="h-10 w-2/3 bg-glass" />
        <Skeleton className="h-4 w-1/2 bg-glass" />
        <Skeleton className="h-24 w-full bg-glass" />
      </div>
    </div>
  )
}
