import type { CalendarEntry, CalendarEntryStatus } from '@shared/types/metadata'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { getTmdbLanguage } from '@/app/i18n'
import { AdminBar } from '@/features/admin/admin-ui'
import { EmptyList, Segments } from '@/features/title/films-chrome'
import { listCalendarEntries } from '@/shared/api'
import {
  type CalendarKindFilter,
  type CalendarPeriod,
  type CalendarView,
  calendarDays,
  calendarEntryHref,
  calendarKindFilters,
  calendarMonthWeeks,
  calendarPeriod,
  countCalendarKinds,
  formatEpisodeNumber,
  groupCalendarEntries,
  parseCalendarDate,
  parseCalendarKind,
  parseCalendarView,
  shiftCalendarAnchor,
  todayCalendarDate,
} from '@/shared/lib/calendar'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Skeleton } from '@/shared/ui/skeleton'

const roundButtonClassName =
  'grid size-9 shrink-0 place-items-center rounded-[9px] bg-glass text-ink transition-colors hover:bg-glass-hover [&_svg]:size-4'

export function CalendarPage() {
  const { i18n, t } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const view = parseCalendarView(searchParams.get('view'))
  const kind = parseCalendarKind(searchParams.get('kind'))
  const today = todayCalendarDate()
  const anchor = parseCalendarDate(searchParams.get('date')) ?? today
  const period = calendarPeriod(view, anchor)
  const language = getTmdbLanguage(i18n.language)
  const range = { from: period.from, to: period.to }
  const calendar = useQuery({
    queryKey: queryKeys.library.calendar(range, language),
    queryFn: () => listCalendarEntries({ ...range, language }),
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  })
  const entries = calendar.data ?? []
  const counts = countCalendarKinds(entries)
  const visible = kind === 'all' ? entries : entries.filter((entry) => entry.kind === kind)

  function update(next: { view?: CalendarView; date?: string | null; kind?: CalendarKindFilter }) {
    const params = new URLSearchParams()
    const nextView = next.view ?? view
    const nextDate = next.date === undefined ? searchParams.get('date') : next.date
    const nextKind = next.kind ?? kind
    if (nextView !== 'month') params.set('view', nextView)
    if (nextDate && nextDate !== today) params.set('date', nextDate)
    if (nextKind !== 'all') params.set('kind', nextKind)
    setSearchParams(params)
  }

  return (
    <>
      <AdminBar title={t('calendar')} />
      <main className="w-full min-w-0 px-4 pt-5 pb-14 sm:px-8 lg:px-[56px]">
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-3">
          <h2 className="mr-2 font-bold text-[22px] text-ink tabular-nums" aria-live="polite">
            {formatPeriod(period, i18n.language)}
          </h2>
          <button
            type="button"
            className={roundButtonClassName}
            aria-label={t(view === 'week' ? 'calendarPreviousWeek' : 'calendarPrevious')}
            onClick={() => update({ date: shiftCalendarAnchor(view, anchor, -1) })}
          >
            <ChevronLeft />
          </button>
          <button
            type="button"
            className={roundButtonClassName}
            aria-label={t(view === 'week' ? 'calendarNextWeek' : 'calendarNext')}
            onClick={() => update({ date: shiftCalendarAnchor(view, anchor, 1) })}
          >
            <ChevronRight />
          </button>
          <button
            type="button"
            className="h-9 shrink-0 rounded-[9px] bg-glass px-3.5 font-semibold text-[14px] text-ink transition-colors hover:bg-glass-hover"
            onClick={() => update({ date: null })}
          >
            {t('calendarToday')}
          </button>
          <span className="flex-1 max-lg:basis-full" />
          <Segments
            label={t('calendarViews')}
            value={view}
            options={[
              { value: 'month', label: t('calendarViewMonth') },
              { value: 'week', label: t('calendarViewWeek') },
              { value: 'list', label: t('calendarViewList') },
            ]}
            onChange={(value) => update({ view: value })}
          />
          <Segments
            label={t('calendarKinds')}
            value={kind}
            options={calendarKindFilters.map((value) => ({
              value,
              label: t(kindLabelKey[value]),
              count: calendar.data ? counts[value] : undefined,
            }))}
            onChange={(value) => update({ kind: value })}
          />
        </div>
        {calendar.error ? (
          <p role="alert" className="rounded-xl bg-glass p-5 text-[14px] text-destructive">
            {calendar.error instanceof Error ? calendar.error.message : t('calendarLoadFailed')}
          </p>
        ) : null}
        {calendar.isLoading ? <Skeleton className="h-[560px] w-full rounded-xl bg-glass" /> : null}
        {calendar.data && visible.length === 0 && view === 'list' ? (
          <EmptyList>
            <b className="block font-semibold text-ink">{t('calendarEmpty')}</b>
            {t('calendarEmptyDescription')}
          </EmptyList>
        ) : null}
        {calendar.data && (visible.length > 0 || view !== 'list') ? (
          <CalendarBody view={view} period={period} entries={visible} today={today} />
        ) : null}
        {calendar.data && visible.length === 0 && view !== 'list' ? (
          <p className="mt-4 text-center text-[14px] text-ink-3">{t('calendarEmpty')}</p>
        ) : null}
      </main>
    </>
  )
}

const kindLabelKey: Record<CalendarKindFilter, string> = {
  all: 'all',
  movie: 'movies',
  series: 'series',
  animation: 'animations',
}

function formatPeriod(period: CalendarPeriod, language: string): string {
  if (period.unit === 'month') {
    return new Intl.DateTimeFormat(language, { year: 'numeric', month: 'long' }).format(dayjs(period.from).toDate())
  }
  const day = new Intl.DateTimeFormat(language, { month: 'long', day: 'numeric' })
  return `${day.format(dayjs(period.from).toDate())} – ${day.format(dayjs(period.to).toDate())}`
}

function CalendarBody({
  view,
  period,
  entries,
  today,
}: {
  view: CalendarView
  period: CalendarPeriod
  entries: CalendarEntry[]
  today: string
}) {
  const byDate = useMemo(() => groupCalendarEntries(entries), [entries])
  if (view === 'list') return <ListView byDate={byDate} today={today} />
  const weeks = view === 'week' ? [calendarDays(period.from, period.to)] : calendarMonthWeeks(period)
  return <DayGrid weeks={weeks} period={period} byDate={byDate} today={today} tall={view === 'week'} />
}

function useDayLabels() {
  const { i18n } = useTranslation()
  return useMemo(() => {
    const weekday = new Intl.DateTimeFormat(i18n.language, { weekday: 'short' })
    const full = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'full' })
    return {
      weekday: (date: string) => weekday.format(dayjs(date).toDate()),
      full: (date: string) => full.format(dayjs(date).toDate()),
    }
  }, [i18n.language])
}

function DayGrid({
  weeks,
  period,
  byDate,
  today,
  tall,
}: {
  weeks: string[][]
  period: CalendarPeriod
  byDate: Map<string, CalendarEntry[]>
  today: string
  tall: boolean
}) {
  const labels = useDayLabels()
  return (
    <div className="border-line border-t border-l">
      <div className="grid grid-cols-7" aria-hidden="true">
        {(weeks[0] ?? []).map((date) => (
          <div
            key={`weekday-${date}`}
            className="border-line border-r border-b px-1.5 py-2.5 font-semibold text-[12px] text-ink-3 sm:px-3"
          >
            {labels.weekday(date)}
          </div>
        ))}
      </div>
      <ol className="grid grid-cols-7">
        {weeks.flat().map((date) => {
          const inPeriod = date >= period.from && date <= period.to
          return (
            <li
              key={date}
              aria-label={labels.full(date)}
              className={cn(
                'flex min-w-0 flex-col gap-1.5 border-line border-r border-b p-1 sm:p-2',
                tall ? 'min-h-[220px] sm:min-h-[420px]' : 'min-h-[84px] sm:min-h-[132px]',
              )}
            >
              <DayNumber date={date} today={date === today} muted={!inPeriod} />
              {inPeriod
                ? (byDate.get(date) ?? []).map((entry) => <CalendarEvent key={entry.id} entry={entry} />)
                : null}
            </li>
          )
        })}
      </ol>
    </div>
  )
}

function DayNumber({ date, today, muted }: { date: string; today: boolean; muted?: boolean }) {
  return (
    <span
      className={cn(
        'font-semibold text-[13px] text-ink-3 tabular-nums',
        muted && 'opacity-40',
        today && 'inline-grid size-[26px] place-items-center rounded-full bg-brand text-brand-ink',
      )}
    >
      {dayjs(date).date()}
    </span>
  )
}

function CalendarEvent({ entry }: { entry: CalendarEntry }) {
  return (
    <Link
      to={calendarEntryHref(entry)}
      className="flex min-w-0 items-center gap-2 rounded-lg bg-glass p-[5px] transition-colors hover:bg-glass-hover focus-visible:outline-2 focus-visible:outline-brand"
    >
      <EventPoster entry={entry} />
      <span className="min-w-0 max-sm:sr-only">
        <b className="block truncate font-semibold text-[12px] text-ink leading-[1.3]">
          <EntryTitle entry={entry} />
        </b>
        <StatusLine entry={entry} />
      </span>
    </Link>
  )
}

function EventPoster({ entry, large = false }: { entry: CalendarEntry; large?: boolean }) {
  return (
    <span
      data-theme="dark"
      className={cn(
        'shrink-0 overflow-hidden bg-ground-raise',
        large ? 'h-[60px] w-10 rounded-md' : 'h-[42px] w-7 rounded-[4px]',
      )}
    >
      {entry.posterUrl ? <img src={entry.posterUrl} alt="" loading="lazy" className="size-full object-cover" /> : null}
    </span>
  )
}

function EntryTitle({ entry }: { entry: CalendarEntry }) {
  const { t } = useTranslation()
  if (entry.type === 'release') return entry.title
  const number = t('calendarEpisodeNumber', {
    season: entry.seasonNumber,
    episode: entry.episodeNumber,
    code: formatEpisodeNumber(entry),
  })
  return `${entry.title} · ${number}`
}

const statusDotClassName: Record<CalendarEntryStatus, string> = {
  available: 'bg-ready',
  following: 'bg-in-flight',
  saved: 'bg-ink-3',
}

function StatusLine({ entry }: { entry: CalendarEntry }) {
  const { t, i18n } = useTranslation()
  const airTime = entry.type === 'episode' ? entry.airTime : null
  const label =
    entry.status === 'available'
      ? t('calendarStatusAvailable')
      : entry.status === 'following'
        ? t('calendarStatusFollowing')
        : entry.type === 'release'
          ? t('calendarStatusSavedRelease', { release: t(releaseLabelKey[entry.release]) })
          : t('calendarStatusSaved')
  return (
    <small className="flex min-w-0 items-center gap-[5px] text-[11px] text-ink-3">
      <i aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', statusDotClassName[entry.status])} />
      <span className="truncate">
        {airTime ? (
          <>
            <time dateTime={airTime}>
              {new Intl.DateTimeFormat(i18n.language, { timeStyle: 'short' }).format(new Date(airTime))}
            </time>
            {' · '}
          </>
        ) : null}
        {label}
      </span>
    </small>
  )
}

function ListView({ byDate, today }: { byDate: Map<string, CalendarEntry[]>; today: string }) {
  const { t } = useTranslation()
  const labels = useDayLabels()
  return (
    <div className="flex flex-col gap-6">
      {[...byDate].map(([date, entries]) => (
        <section key={date} aria-label={labels.full(date)}>
          <h3 className="mb-2 flex items-center gap-2 font-semibold text-[14px] text-ink-2">
            {labels.full(date)}
            {date === today ? <span className="text-[12px] text-ink">{t('calendarToday')}</span> : null}
          </h3>
          <div className="overflow-hidden rounded-[14px] bg-glass">
            {entries.map((entry) => (
              <Link
                key={entry.id}
                to={calendarEntryHref(entry)}
                className="flex items-center gap-4 border-line border-t px-4 py-3 first:border-t-0 hover:bg-glass-hover focus-visible:bg-glass-hover focus-visible:outline-none"
              >
                <EventPoster entry={entry} large />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold text-[15px] text-ink">
                    <EntryTitle entry={entry} />
                  </span>
                  {entry.type === 'episode' && (entry.episodeTitle || entry.seasonFinale) ? (
                    <span className="block truncate text-[13px] text-ink-3">
                      {[entry.episodeTitle, entry.seasonFinale ? t('calendarSeasonFinale') : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  ) : null}
                </span>
                <span className="shrink-0">
                  <StatusLine entry={entry} />
                </span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

const releaseLabelKey = {
  theatrical: 'calendarReleaseTheatrical',
  digital: 'calendarReleaseDigital',
  physical: 'calendarReleasePhysical',
} as const
