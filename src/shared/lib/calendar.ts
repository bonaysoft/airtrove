import type { CalendarEntry, CalendarEntryKind } from '@shared/types/metadata'
import dayjs, { type Dayjs } from 'dayjs'

export type CalendarView = 'month' | 'week' | 'list'
export type CalendarKindFilter = 'all' | CalendarEntryKind

export const calendarViews: CalendarView[] = ['month', 'week', 'list']
export const calendarKindFilters: CalendarKindFilter[] = ['all', 'movie', 'series', 'animation']

const DATE_FORMAT = 'YYYY-MM-DD'

export interface CalendarPeriod {
  unit: 'month' | 'week'
  from: string
  to: string
}

export function formatCalendarDate(value: Dayjs): string {
  return value.format(DATE_FORMAT)
}

export function todayCalendarDate(): string {
  return formatCalendarDate(dayjs())
}

export function parseCalendarDate(value: string | null): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  return formatCalendarDate(dayjs(value)) === value ? value : null
}

export function parseCalendarView(value: string | null): CalendarView {
  return calendarViews.find((view) => view === value) ?? 'month'
}

export function parseCalendarKind(value: string | null): CalendarKindFilter {
  return calendarKindFilters.find((kind) => kind === value) ?? 'all'
}

function startOfWeek(value: Dayjs): Dayjs {
  return value.subtract((value.day() + 6) % 7, 'day').startOf('day')
}

export function calendarPeriod(view: CalendarView, anchor: string): CalendarPeriod {
  const date = dayjs(anchor)
  if (view === 'week') {
    const start = startOfWeek(date)
    return { unit: 'week', from: formatCalendarDate(start), to: formatCalendarDate(start.add(6, 'day')) }
  }
  return {
    unit: 'month',
    from: formatCalendarDate(date.startOf('month')),
    to: formatCalendarDate(date.endOf('month')),
  }
}

export function shiftCalendarAnchor(view: CalendarView, anchor: string, delta: -1 | 1): string {
  const period = calendarPeriod(view, anchor)
  return formatCalendarDate(dayjs(period.from).add(delta, period.unit))
}

export function calendarDays(from: string, to: string): string[] {
  const days: string[] = []
  for (let day = dayjs(from); !day.isAfter(dayjs(to), 'day'); day = day.add(1, 'day')) {
    days.push(formatCalendarDate(day))
  }
  return days
}

export function calendarMonthWeeks(period: CalendarPeriod): string[][] {
  const start = startOfWeek(dayjs(period.from))
  const end = startOfWeek(dayjs(period.to)).add(6, 'day')
  const days = calendarDays(formatCalendarDate(start), formatCalendarDate(end))
  return Array.from({ length: days.length / 7 }, (_, week) => days.slice(week * 7, week * 7 + 7))
}

export function groupCalendarEntries(entries: CalendarEntry[]): Map<string, CalendarEntry[]> {
  const byDate = new Map<string, CalendarEntry[]>()
  for (const entry of entries) byDate.set(entry.date, [...(byDate.get(entry.date) ?? []), entry])
  return byDate
}

export function countCalendarKinds(entries: CalendarEntry[]): Record<CalendarKindFilter, number> {
  const counts: Record<CalendarKindFilter, number> = { all: entries.length, movie: 0, series: 0, animation: 0 }
  for (const entry of entries) counts[entry.kind] += 1
  return counts
}

export function calendarEntryHref(entry: CalendarEntry): string {
  return entry.type === 'release' ? `/movies/${entry.tmdbId}` : `/series/${entry.tmdbId}`
}

export function formatEpisodeNumber(entry: { seasonNumber: number; episodeNumber: number }): string {
  return `S${String(entry.seasonNumber).padStart(2, '0')}E${String(entry.episodeNumber).padStart(2, '0')}`
}
