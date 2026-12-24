import type { CalendarEntry } from '@shared/types/metadata'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

function release(date: string, tmdbId: number, title: string): CalendarEntry {
  return {
    id: `tmdb:movie:${tmdbId}:theatrical`,
    type: 'release',
    kind: 'movie',
    release: 'theatrical',
    date,
    mediaKey: `tmdb:movie:${tmdbId}`,
    tmdbId,
    title,
    posterUrl: null,
    status: 'saved',
  }
}

function episode(
  date: string,
  tmdbId: number,
  title: string,
  [seasonNumber, episodeNumber]: [number, number],
  kind: 'series' | 'animation' = 'series',
): CalendarEntry {
  return {
    id: `tmdb:tv:${tmdbId}:s${seasonNumber}e${episodeNumber}`,
    type: 'episode',
    kind,
    date,
    mediaKey: `tmdb:tv:${tmdbId}`,
    tmdbId,
    title,
    posterUrl: null,
    status: tmdbId === 1399 ? 'following' : 'available',
    seasonNumber,
    episodeNumber,
    episodeTitle: null,
    seasonFinale: false,
    airTime: null,
  }
}

const BETA_AIRS = '2026-12-08T01:00:00.000Z'

const schedule = [
  release('2026-12-03', 11, 'Dune Three'),
  episode('2026-12-03', 21, 'Gilded Age', [3, 6]),
  episode('2026-12-05', 31, 'Korra', [2, 1], 'animation'),
  { ...episode('2026-12-08', 1399, 'Beta Series', [2, 4]), airTime: BETA_AIRS },
  release('2026-12-18', 12, 'Avengers Five'),
  episode('2026-12-22', 21, 'Gilded Age', [3, 9]),
]

let requests: URL[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 10, 30, 10))
  requests = []
  server.use(
    http.get('/api/calendar-entries', ({ request }) => {
      const url = new URL(request.url)
      requests.push(url)
      const from = url.searchParams.get('from') ?? ''
      const to = url.searchParams.get('to') ?? ''
      return HttpResponse.json({ items: schedule.filter((entry) => entry.date >= from && entry.date <= to) })
    }),
  )
})

afterEach(() => vi.useRealTimers())

function toolbar(): HTMLElement {
  const bar = screen.getByRole('button', { name: 'Today' }).parentElement
  if (!bar) throw new Error('The calendar controls are missing.')
  return bar
}

function entryNames(): string[] {
  return screen
    .queryAllByRole('link')
    .filter((link) => /^\/(movies|series)\/\d+$/.test(link.getAttribute('href') ?? ''))
    .map((link) => link.querySelector('b, span.font-semibold')?.textContent ?? '')
}

async function shownPeriod(name: string | RegExp) {
  return within(toolbar()).findByRole('heading', { level: 2, name })
}

describe('calendar', () => {
  it('shows a saved series episode on its air date next month [spec: calendar/library-episodes]', async () => {
    renderApp('/calendar')
    await screen.findByRole('heading', { level: 1, name: 'Calendar' })
    await shownPeriod('November 2026')
    expect(await screen.findByText('Nothing new in this period')).toBeInTheDocument()
    expect(requests.at(-1)?.search).toBe('?from=2026-11-01&to=2026-11-30&language=en-US')

    fireEvent.click(within(toolbar()).getByRole('button', { name: 'Next month' }))
    await shownPeriod('December 2026')
    const day = await screen.findByRole('listitem', { name: 'Tuesday, December 8, 2026' })
    const link = within(day).getByRole('link', { name: /Beta Series/ })
    const airs = new Intl.DateTimeFormat('en-US', { timeStyle: 'short' }).format(new Date(BETA_AIRS))
    expect(link).toHaveTextContent(`Beta Series · S02E04${airs} · Fetched when it airs`)
    expect(within(link).getByText(airs)).toHaveAttribute('datetime', BETA_AIRS)
    expect(link).toHaveAttribute('href', '/series/1399')
    expect(requests.at(-1)?.search).toBe('?from=2026-12-01&to=2026-12-31&language=en-US')
    const library = within(await screen.findByRole('listitem', { name: 'Thursday, December 3, 2026' }))
    expect(library.getByRole('link', { name: /Gilded Age/ })).toHaveTextContent('Gilded Age · S03E06In library')
    expect(library.getByRole('link', { name: /Dune Three/ })).toHaveTextContent('Dune ThreeIn theaters · Saved')
  })

  it('filters by kind with a count on each filter [spec: calendar/filter-kind]', async () => {
    const { router } = renderApp('/calendar?date=2026-12-01')
    const kinds = await screen.findByRole('group', { name: 'Kind' })
    await waitFor(() => expect(within(kinds).getByRole('button', { name: /^All/ })).toHaveTextContent(/^All\s*6$/))
    expect(within(kinds).getByRole('button', { name: /^Movies/ })).toHaveTextContent(/^Movies\s*2$/)
    expect(within(kinds).getByRole('button', { name: /^Series/ })).toHaveTextContent(/^Series\s*3$/)
    expect(within(kinds).getByRole('button', { name: /^Animations/ })).toHaveTextContent(/^Animations\s*1$/)
    expect(entryNames()).toHaveLength(6)

    const expected = {
      Movies: ['Dune Three', 'Avengers Five'],
      Series: ['Gilded Age · S03E06', 'Beta Series · S02E04', 'Gilded Age · S03E09'],
      Animations: ['Korra · S02E01'],
    }
    for (const [label, names] of Object.entries(expected)) {
      fireEvent.click(within(kinds).getByRole('button', { name: new RegExp(`^${label}`) }))
      await waitFor(() => expect(entryNames()).toEqual(names))
    }
    expect(router.state.location.search).toBe('?date=2026-12-01&kind=animation')

    fireEvent.click(within(kinds).getByRole('button', { name: /^All/ }))
    await waitFor(() => expect(entryNames()).toHaveLength(6))
  })

  it('shows the same entries in month, week and list views, and Today returns to the current period [spec: calendar/views]', async () => {
    const { router } = renderApp('/calendar?date=2026-12-01')
    const views = await screen.findByRole('group', { name: 'View' })
    await screen.findByRole('listitem', { name: 'Tuesday, December 8, 2026' })
    const month = entryNames()
    expect(month).toEqual([
      'Dune Three',
      'Gilded Age · S03E06',
      'Korra · S02E01',
      'Beta Series · S02E04',
      'Avengers Five',
      'Gilded Age · S03E09',
    ])

    fireEvent.click(within(views).getByRole('button', { name: 'List' }))
    await shownPeriod('December 2026')
    await waitFor(() =>
      expect(screen.queryByRole('listitem', { name: 'Tuesday, December 8, 2026' })).not.toBeInTheDocument(),
    )
    expect(entryNames()).toEqual(month)
    expect(screen.getByRole('region', { name: 'Tuesday, December 8, 2026' })).toHaveTextContent('Beta Series')

    fireEvent.click(within(views).getByRole('button', { name: 'Week' }))
    await shownPeriod('November 30 – December 6')
    await screen.findByRole('listitem', { name: 'Sunday, December 6, 2026' })
    await waitFor(() => expect(entryNames()).toEqual(['Dune Three', 'Gilded Age · S03E06', 'Korra · S02E01']))
    expect(requests.at(-1)?.search).toBe('?from=2026-11-30&to=2026-12-06&language=en-US')

    fireEvent.click(within(toolbar()).getByRole('button', { name: 'Next week' }))
    await shownPeriod('December 7 – December 13')
    await waitFor(() => expect(entryNames()).toEqual(['Beta Series · S02E04']))

    fireEvent.click(within(toolbar()).getByRole('button', { name: 'Today' }))
    await shownPeriod('November 30 – December 6')
    expect(router.state.location.search).toBe('?view=week')
    expect(within(screen.getByRole('listitem', { name: 'Monday, November 30, 2026' })).getByText('30')).toHaveClass(
      'bg-brand',
    )

    fireEvent.click(within(views).getByRole('button', { name: 'Month' }))
    await shownPeriod('November 2026')
    expect(router.state.location.search).toBe('')
    expect(await screen.findByText('Nothing new in this period')).toBeInTheDocument()
  })
})
