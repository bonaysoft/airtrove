import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { TorrentFull } from '@shared/types/acquisition'
import type { MediaDetails, MediaEpisode, MediaSeasonDetails, MediaSeasonSummary } from '@shared/types/metadata'
import type { RequestSummary } from '@shared/types/requests'
import type { SeriesPlayback } from '@shared/types/shelf'
import type { Subscription } from '@shared/types/subscriptions'
import type {
  MediaExtras,
  MediaFileTech,
  MediaVersion,
  SeasonAvailability,
  TitleAvailability,
} from '@shared/types/views'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { server } from '@/test/msw'
import { pageOf } from '@/test/pages'
import { streamedSearch } from '@/test/releases'
import { noAvailability, renderApp } from '@/test/render-app'

const SEVERANCE = 95396
const KEY = `tmdb:tv:${SEVERANCE}`

describe('series page', () => {
  afterEach(() => vi.restoreAllMocks())

  it('sums each season up in the season picker and keeps the chosen season in the address [spec: series/seasons]', async () => {
    serveSeries(series(), {
      ...noAvailability(KEY),
      state: 'available',
      seasons: [
        { seasonNumber: 1, episodeCount: 9 },
        { seasonNumber: 2, episodeCount: 6 },
      ],
    })
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    serveSeason(2, [episode(1)], seasonAvailability(2, {}))
    const { router } = renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Choose a season, now Season 1' }))
    const seasons = await screen.findAllByRole('menuitemradio')
    expect(seasons.map((season) => season.textContent)).toEqual([
      'Season 19 episodes · all in your library',
      'Season 210 episodes · 6 in your library · 4 missing',
      'Season 3Not aired yet',
    ])
    expect(seasons[0]).toHaveAttribute('aria-checked', 'true')

    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    fireEvent.click(seasons[2] as HTMLElement)
    await waitFor(() => expect(router.state.location.search).toBe('?s=3'))
    expect(scrollTo).not.toHaveBeenCalled()
    expect(await screen.findByText('Season 3 has not aired yet')).toBeInTheDocument()
    expect(
      screen.getByText('Follow the series to hear of its new seasons, or to have them requested.'),
    ).toBeInTheDocument()

    await act(() => router.navigate(`/series/${SEVERANCE}/seasons/2`))
    await waitFor(() => expect(router.state.location.search).toBe('?s=2'))
    expect(await screen.findByRole('button', { name: 'Choose a season, now Season 2' })).toBeInTheDocument()
  })

  it('shows each episode’s state and plays episodes while they download [spec: series/episode-states]', async () => {
    browserPlaysMp4()
    serveSeries(series(), {
      ...noAvailability(KEY),
      state: 'available',
      seasons: [{ seasonNumber: 2, episodeCount: 1 }],
    })
    serveSeason(
      2,
      [episode(1), episode(2), episode(3), episode(4, '2099-01-01')],
      seasonAvailability(2, {
        state: 'available',
        episodes: [
          { episodeNumber: 1, state: 'available', versions: [version('f-1', 2, 1)], download: null },
          {
            episodeNumber: 2,
            state: 'downloading',
            versions: [],
            download: {
              downloadId: 'dl-1',
              fileIdx: 1,
              playable: true,
              links: { stream: '/api/downloads/dl-1/files/1/stream' },
            },
          },
        ],
        otherEpisodes: 'requested',
        downloads: [
          {
            id: 'dl-1',
            status: 'running',
            stage: 'downloading',
            downloadedBytes: 4,
            totalBytes: 10,
            progress: 0.4,
            playable: true,
            links: { files: '/api/downloads/dl-1/files' },
          },
        ],
        request: { id: 'r-1', status: 'approved', seasonNumber: 2, rejectionReason: null },
      }),
    )
    const first = renderApp(`/series/${SEVERANCE}?s=2`, { role: 'user' })

    const row1 = await screen.findByRole('listitem', { name: 'Episode 1: Chapter 1' })
    expect(within(row1).queryByText('1080p')).toBeNull()
    expect(within(row1).getByRole('link', { name: 'Play Episode 1: Chapter 1' })).toHaveAttribute(
      'href',
      `/watch/tv/${SEVERANCE}/2/1?file=f-1`,
    )
    const row2 = screen.getByRole('listitem', { name: 'Episode 2: Chapter 2' })
    expect(within(row2).getByText('Play while downloading · 40%')).toBeInTheDocument()
    const playNow = within(row2).getByRole('link', { name: 'Play Episode 2: Chapter 2' })
    const row3 = screen.getByRole('listitem', { name: 'Episode 3: Chapter 3' })
    expect(within(row3).getByText('Queued')).toBeInTheDocument()
    expect(within(row3).queryByRole('link')).toBeNull()
    const row4 = screen.getByRole('listitem', { name: 'Episode 4: Chapter 4' })
    expect(within(row4).getByText('Airs 2099-01-01')).toBeInTheDocument()
    expect(within(row4).queryByRole('link')).toBeNull()
    expect(screen.getByRole('link', { name: 'Play · S2 E1' })).toHaveAttribute(
      'href',
      `/watch/tv/${SEVERANCE}/2/1?file=f-1`,
    )

    fireEvent.click(playNow)
    await waitFor(() => expect(first.router.state.location.pathname).toBe(`/watch/tv/${SEVERANCE}/2/2`))
    expect(await screen.findByLabelText(/^Severance/, { selector: 'video' })).toHaveAttribute(
      'src',
      '/api/downloads/dl-1/files/1/stream',
    )

    await act(() => first.router.navigate(`/watch/tv/${SEVERANCE}/2/1?file=f-1`))
    expect(await screen.findByLabelText(/^Severance/, { selector: 'video' })).toHaveAttribute(
      'src',
      '/api/media-files/f-1/stream',
    )

    await act(() => first.router.navigate(`/watch/tv/${SEVERANCE}/2/3`))
    expect(await screen.findByText('This cannot play on the web yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to the season' })).toHaveAttribute('href', `/series/${SEVERANCE}?s=2`)
  })

  it('shows Watched and Resume per episode, and Play goes on where the member left off [spec: playback/resume]', async () => {
    browserPlaysMp4()
    const held = (episodeNumber: number) => ({
      episodeNumber,
      state: 'available' as const,
      versions: [version(`f-${episodeNumber}`, 1, episodeNumber)],
      download: null,
    })
    const place = (episodeNumber: number, positionSeconds: number, played: boolean) => ({
      seasonNumber: 1,
      episodeNumber,
      positionSeconds,
      durationSeconds: 50 * 60,
      played,
    })
    serveSeries(
      series(),
      { ...noAvailability(KEY), state: 'available', seasons: [{ seasonNumber: 1, episodeCount: 4 }] },
      {
        episodes: [place(1, 0, true), place(2, 0, true), place(3, 27 * 60, false)],
        upNext: { seasonNumber: 1, episodeNumber: 3 },
      },
    )
    serveSeason(
      1,
      [episode(1), episode(2), episode(3), episode(4)],
      seasonAvailability(1, { state: 'available', episodes: [held(1), held(2), held(3), held(4)] }),
    )
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const row1 = await screen.findByRole('listitem', { name: 'Episode 1: Chapter 1' })
    expect(within(row1).getByText('Watched')).toBeInTheDocument()
    expect(within(row1).getByRole('link', { name: 'Play Episode 1: Chapter 1' })).toHaveAttribute(
      'href',
      `/watch/tv/${SEVERANCE}/1/1?file=f-1`,
    )
    const row3 = screen.getByRole('listitem', { name: 'Episode 3: Chapter 3' })
    expect(within(row3).getByText('23 min left')).toBeInTheDocument()
    expect(within(row3).getByRole('link', { name: 'Play Episode 3: Chapter 3' })).toHaveAttribute(
      'href',
      `/watch/tv/${SEVERANCE}/1/3?file=f-3`,
    )
    expect(
      within(screen.getByRole('listitem', { name: 'Episode 4: Chapter 4' })).getByRole('link', {
        name: 'Play Episode 4: Chapter 4',
      }),
    ).toHaveAttribute('href', `/watch/tv/${SEVERANCE}/1/4?file=f-4`)
    expect(await screen.findByRole('link', { name: 'Resume · S1 E3' })).toHaveAttribute(
      'href',
      `/watch/tv/${SEVERANCE}/1/3?file=f-3`,
    )
  })

  it('counts the aired episodes a partly held season is missing and marks them [spec: series/missing-episodes]', async () => {
    browserPlaysMp4()
    const held = (episodeNumber: number) => ({
      episodeNumber,
      state: 'available' as const,
      versions: [version(`f-${episodeNumber}`, 1, episodeNumber)],
      download: null,
    })
    serveSeries(
      series({ status: 'Ended', seasons: [seasonSummary(1, '2022-02-18', 4), seasonSummary(2, '2025-01-17', 10)] }),
      { ...noAvailability(KEY), state: 'available', seasons: [{ seasonNumber: 1, episodeCount: 2 }] },
    )
    serveSeason(
      1,
      [episode(1), episode(2), episode(3), episode(4)],
      seasonAvailability(1, { state: 'available', episodes: [held(1), held(2)] }),
    )
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    expect(await screen.findByText('2/4 in your library')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Request Season 1' })).toHaveTextContent('Request')
    expect(
      within(screen.getByRole('listitem', { name: 'Episode 3: Chapter 3' })).getByText('Not in your library'),
    ).toBeInTheDocument()
    expect(
      within(screen.getByRole('listitem', { name: 'Episode 1: Chapter 1' })).queryByText('Not in your library'),
    ).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Choose a season, now Season 1' }))
    const [first] = await screen.findAllByRole('menuitemradio')
    expect(first).toHaveTextContent('4 episodes · 2 in your library · 2 missing')
  })

  it('never shows the series it came from while the next one loads', async () => {
    serveSeries(series(), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    let release: () => void = () => {}
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/catalog/series/1396', async () => {
        await pending
        return HttpResponse.json({ ...series(), id: 1396, title: 'Breaking Bad', originalTitle: 'Breaking Bad' })
      }),
    )
    const { router } = renderApp(`/series/${SEVERANCE}`, { role: 'user' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Severance' })).toBeInTheDocument()

    await act(() => router.navigate('/series/1396'))
    await waitFor(() => expect(screen.queryByRole('heading', { level: 1, name: 'Severance' })).toBeNull())
    expect(screen.queryByText('Mark leads a team of office workers.')).toBeNull()

    release()
    expect(await screen.findByRole('heading', { level: 1, name: 'Breaking Bad' })).toBeInTheDocument()
  })

  it('opens on what the poster already knows and asks for the season at once', async () => {
    serveSeries(series(), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    let release: () => void = () => {}
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const asked: string[] = []
    server.use(
      http.get(`/api/catalog/series/${SEVERANCE}`, async () => {
        await pending
        return HttpResponse.json(series())
      }),
      http.get(`/api/catalog/series/${SEVERANCE}/seasons/1`, ({ request }) => {
        asked.push(new URL(request.url).pathname)
        return HttpResponse.json({ ...seasonSummary(1, '2022-02-18', 1), seriesId: SEVERANCE, episodes: [episode(1)] })
      }),
    )
    const { router } = renderApp('/requests', { role: 'user' })
    const { seasons: _seasons, ...item } = series()
    await act(() => router.navigate(`/series/${SEVERANCE}`, { state: { media: item } }))

    expect(await screen.findByRole('heading', { level: 1, name: 'Severance' })).toBeInTheDocument()
    await waitFor(() => expect(asked).toEqual([`/api/catalog/series/${SEVERANCE}/seasons/1`]))

    release()
    expect(await screen.findByRole('listitem', { name: 'Episode 1: Chapter 1' })).toBeInTheDocument()
  })

  it('holds the title until the logo art is known, so the plain title never flashes first', async () => {
    let release: () => void = () => {}
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    serveSeries(series(), noAvailability(KEY), undefined, async () => {
      await pending
      return { collection: null, directorFilms: [], externalRatings: [], logoUrl: 'https://assets.test/logo.png' }
    })
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1, name: 'Severance' })
    await screen.findByRole('listitem', { name: 'Episode 1: Chapter 1' })
    expect(within(heading).getByText('Severance')).toHaveClass('sr-only')

    release()
    expect(await within(heading).findByRole('img', { name: 'Severance' })).toHaveAttribute(
      'src',
      'https://assets.test/logo.png',
    )
  })

  it('shows the cast and recommended series below the episodes', async () => {
    const recommended = { ...series(), id: 1396, title: 'Breaking Bad', originalTitle: 'Breaking Bad' }
    serveSeries(
      series({
        cast: [{ id: 7, name: 'Adam Scott', role: 'Mark Scout', portraitUrl: null }],
        recommendations: [recommended],
      }),
      noAvailability(KEY),
    )
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const cast = await screen.findByRole('region', { name: 'Cast' })
    expect(within(cast).getByRole('link', { name: /Adam Scott/ })).toHaveAttribute('href', '/people/7')
    const related = screen.getByRole('region', { name: 'Recommendations' })
    expect(within(related).getByRole('link', { name: /Breaking Bad/ })).toHaveAttribute('href', '/series/1396')
  })

  it('follows an airing series to be told of new seasons or to request them, and offers no Follow once it has ended [spec: follows/choice]', async () => {
    const requested: unknown[] = []
    serveSeries(series({ status: 'Returning Series' }), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    server.use(
      http.post('/api/requests', async ({ request }) => {
        requested.push(await request.json())
        return HttpResponse.json({ id: 'r-1' }, { status: 201 })
      }),
    )
    const view = renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const follow = await screen.findByRole('button', { name: 'Follow' })
    expect(follow).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('Airing')).toBeInTheDocument()
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.click(follow)
    expect(await screen.findByRole('menuitemradio', { name: 'Tell me of new seasons' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Request new seasons' }))
    expect(screen.queryByRole('menuitemradio', { name: 'Earlier ones too' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Follow' }))
    const following = await screen.findByRole('button', { name: 'Following' })
    await waitFor(() => expect(following).toHaveAttribute('aria-pressed', 'true'))
    expect(following).toHaveAttribute('title', 'Requests new seasons')

    fireEvent.click(following)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Tell me of new seasons' }))
    await waitFor(() => expect(followWrites.at(-1)).toEqual({ change: KEY, mode: 'notify' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop following' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Follow' })).toHaveAttribute('aria-pressed', 'false'))
    expect(followWrites).toEqual([{ follow: KEY, mode: 'auto' }, { change: KEY, mode: 'notify' }, { unfollow: KEY }])
    expect(requested).toEqual([])
    view.unmount()

    serveSeries(series({ status: 'Ended' }), noAvailability(KEY))
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })
    expect(await screen.findByRole('button', { name: 'Request' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Follow' })).toBeNull()
    expect(screen.queryByText('Airing')).toBeNull()
  })

  it('clears the new seasons of a followed series when its page opens [spec: follows/saved]', async () => {
    serveSeries(series({ status: 'Returning Series' }), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    follows = [seriesFollow(KEY, 'Severance', { mode: 'notify', newCount: 1 })]
    const seen: string[] = []
    server.use(
      http.put('/api/subscriptions/:key/seen-marker', ({ params }) => {
        seen.push(decodeURIComponent(String(params.key)))
        follows = [{ ...(follows[0] as Subscription), newCount: 0 }]
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })
    expect(await screen.findByRole('button', { name: 'Following' })).toHaveAttribute('title', 'Nothing new')
    expect(seen).toEqual([KEY])
  })

  it('gets the chosen seasons of an ended series, then shows the request on the page and in My requests [spec: requests/get-series]', async () => {
    let availability: TitleAvailability = noAvailability(KEY)
    let mine: RequestSummary[] = []
    const posted: unknown[] = []
    serveSeries(series({ status: 'Ended' }), () => availability)
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    server.use(
      http.get('/api/request-policy', () => HttpResponse.json({ autoApprove: false })),
      http.get('/api/requests', () =>
        HttpResponse.json({
          items: mine,
          pagination: { page: 1, pageSize: 30, totalItems: mine.length, totalPages: 1 },
        }),
      ),
      http.post('/api/requests', async ({ request }) => {
        const body = (await request.json()) as { seasonNumber: number }
        posted.push(body)
        availability = {
          ...availability,
          state: 'requested',
          requests: [
            ...availability.requests,
            {
              id: `r-${body.seasonNumber}`,
              status: 'pending',
              seasonNumber: body.seasonNumber,
              rejectionReason: null,
            },
          ],
        }
        mine = [...mine, requestSummary(body.seasonNumber)]
        return HttpResponse.json({ id: `r-${body.seasonNumber}` }, { status: 201 })
      }),
    )
    const { router } = renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    const dialog = await screen.findByRole('dialog', { name: 'Get Severance' })
    expect(await within(dialog).findByRole('checkbox', { name: /All 2 seasons/ })).toBeChecked()
    expect(within(dialog).getByRole('checkbox', { name: /Season 1/ })).toBeChecked()
    expect(within(dialog).queryByRole('checkbox', { name: /Season 3/ })).toBeNull()
    expect(within(dialog).queryByRole('switch')).toBeNull()
    expect(
      await within(dialog).findByText('Needs an administrator’s approval; it starts once approved'),
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Get 2 seasons · 19 episodes' })).toBeEnabled()

    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Season 2/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Get 1 season · 9 episodes' }))
    await waitFor(() => expect(posted).toEqual([{ mediaKey: KEY, seasonNumber: 1 }]))

    expect(await screen.findByText('Waiting for approval')).toBeInTheDocument()
    await act(() => router.navigate('/requests'))
    expect(await screen.findByRole('link', { name: 'Severance' })).toHaveAttribute('href', `/series/${SEVERANCE}?s=1`)
  })

  it('gets the seasons still missing from an airing series, following the newest by default [spec: requests/get-series]', async () => {
    const posted: unknown[] = []
    serveSeries(series({ status: 'Returning Series' }), {
      ...noAvailability(KEY),
      state: 'available',
      seasons: [{ seasonNumber: 1, episodeCount: 9 }],
    })
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    server.use(
      http.get('/api/request-policy', () => HttpResponse.json({ autoApprove: true })),
      http.post('/api/requests', async ({ request }) => {
        posted.push(await request.json())
        return HttpResponse.json({ id: 'r-2' }, { status: 201 })
      }),
    )
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request more seasons' }))
    const dialog = await screen.findByRole('dialog', { name: 'Get Severance' })
    const held = await within(dialog).findByRole('checkbox', { name: /Season 1/ })
    expect(held).toBeDisabled()
    expect(held.closest('label')).toHaveTextContent('In your library')
    expect(within(dialog).getByRole('checkbox', { name: /Season 2/ })).toBeChecked()
    expect(within(dialog).getByRole('switch', { name: 'Follow' })).toBeChecked()
    expect(
      await within(dialog).findByText('Your requests are approved automatically; it starts right away'),
    ).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Get 1 season · 10 episodes' }))
    await waitFor(() => expect(posted).toEqual([{ mediaKey: KEY, seasonNumber: 2 }]))
    await waitFor(() => expect(followWrites).toEqual([{ follow: KEY, mode: 'notify' }]))
  })

  it('says once, beside the button, that the weekly quota refused the seasons, and stays open [spec: users/quota-at-control]', async () => {
    serveSeries(series({ status: 'Ended' }), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    let posts = 0
    server.use(
      http.get('/api/request-policy', () =>
        HttpResponse.json({ autoApprove: true, weeklyQuotas: { tv: { limit: 1, remaining: 1, retryAt: null } } }),
      ),
      http.post('/api/requests', () => {
        posts += 1
        return HttpResponse.json(quotaProblem(), { status: 429 })
      }),
    )
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    const dialog = await screen.findByRole('dialog', { name: 'Get Severance' })
    expect(await within(dialog).findByText(/1 season left this week/)).toBeInTheDocument()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Get 2 seasons · 19 episodes' }))

    const alert = await within(dialog).findByRole('alert')
    await waitFor(() => expect(posts).toBe(2))
    expect(alert.textContent).toMatch(/^You have used this week’s 1 season requests\. You can request another after/)
    expect(alert.textContent?.match(/You have used/g)).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'Get Severance' })).toBeInTheDocument()
  })

  it('explains a used-up season quota in Get it instead of promising an instant start [spec: users/quota-at-control]', async () => {
    serveSeries(series({ status: 'Ended' }), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    server.use(
      http.get('/api/request-policy', () =>
        HttpResponse.json({
          autoApprove: true,
          weeklyQuotas: { tv: { limit: 2, remaining: 0, retryAt: '2026-12-05T08:30:00Z' } },
        }),
      ),
    )
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    const dialog = await screen.findByRole('dialog', { name: 'Get Severance' })
    expect(await within(dialog).findByText(/You have used this week’s 2 season requests/)).toBeInTheDocument()
    expect(within(dialog).queryByText(/approved automatically/)).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Get 2 seasons · 19 episodes' })).toBeDisabled()
  })

  it('shows series core details while extras are pending, then merges ratings and fallback logo as they arrive', async () => {
    let resolveExtras!: (value: MediaExtras) => void
    const pendingExtras = new Promise<MediaExtras>((resolve) => {
      resolveExtras = resolve
    })
    serveSeries(series(), noAvailability(KEY), { episodes: [], upNext: null }, () => pendingExtras)
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Severance' })).toBeInTheDocument()
    expect(screen.getByText('Mark leads a team of office workers.')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Request' })).toBeInTheDocument()
    expect(screen.queryByText('8.7/10')).toBeNull()

    resolveExtras({
      collection: null,
      directorFilms: [],
      externalRatings: [{ source: 'imdb', value: '8.7/10', url: 'https://www.imdb.com/title/tt11280740/' }],
      logoUrl: 'https://assets.fanart.tv/severance.png',
    })

    expect(await screen.findByText('8.7/10')).toBeInTheDocument()
    expect(within(screen.getByRole('heading', { level: 1 })).getByRole('img', { name: 'Severance' })).toHaveAttribute(
      'src',
      'https://assets.fanart.tv/severance.png',
    )
  })

  it('sends the core extrasContext as context on the extras request and omits it when core has none', async () => {
    const seen: Array<string | null> = []
    const defaultExtras: MediaExtras = { collection: null, directorFilms: [], externalRatings: [] }
    const capture = () =>
      server.use(
        http.get(`/api/catalog/series/${SEVERANCE}/extras`, ({ request }) => {
          seen.push(new URL(request.url).searchParams.get('context'))
          return HttpResponse.json(defaultExtras)
        }),
      )

    serveSeries(series({ extrasContext: '{"title":"Severance"}' }), noAvailability(KEY))
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    capture()
    const first = renderApp(`/series/${SEVERANCE}`, { role: 'user' })
    await waitFor(() => expect(seen).toEqual(['{"title":"Severance"}']))
    first.unmount()

    seen.length = 0
    serveSeries(series(), noAvailability(KEY))
    capture()
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })
    await waitFor(() => expect(seen).toEqual([null]))
  })

  it('uses the title extras bring before the heading shows [spec: title/heading-settles]', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    let resolveExtras!: (value: MediaExtras) => void
    const pendingExtras = new Promise<MediaExtras>((resolve) => {
      resolveExtras = resolve
    })
    serveSeries(
      series({ title: 'Sousou no Frieren', originalTitle: '葬送のフリーレン' }),
      noAvailability(KEY),
      undefined,
      () => pendingExtras,
    )
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1, name: 'Sousou no Frieren' })
    expect(within(heading).getByText('Sousou no Frieren')).toHaveClass('sr-only')
    resolveExtras({
      collection: null,
      directorFilms: [],
      externalRatings: [],
      title: '葬送的芙莉莲',
    })
    await waitFor(() => expect(heading).toHaveTextContent('葬送的芙莉莲'))
    expect(within(heading).getByText('葬送的芙莉莲')).not.toHaveClass('sr-only')
    expect(heading).not.toHaveTextContent('Sousou no Frieren')
  })

  it('keeps the title it painted when extras bring another later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    let resolveExtras!: (value: MediaExtras) => void
    const pendingExtras = new Promise<MediaExtras>((resolve) => {
      resolveExtras = resolve
    })
    serveSeries(
      series({ title: 'Sousou no Frieren', originalTitle: '葬送のフリーレン' }),
      noAvailability(KEY),
      undefined,
      () => pendingExtras,
    )
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1, name: 'Sousou no Frieren' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600)
    })
    expect(within(heading).getByText('Sousou no Frieren')).not.toHaveClass('sr-only')

    resolveExtras({
      collection: null,
      directorFilms: [],
      externalRatings: [{ source: 'imdb', value: '8.7/10', url: 'https://www.imdb.com/title/tt11280740/' }],
      title: '葬送的芙莉莲',
    })
    expect(await screen.findByText('8.7/10')).toBeInTheDocument()
    const after = screen.getByRole('heading', { level: 1 })
    expect(after).toHaveTextContent('Sousou no Frieren')
    expect(after).not.toHaveTextContent('葬送的芙莉莲')
    expect(screen.queryByText('葬送的芙莉莲')).toBeNull()
  })

  it('starts over on another series, holding its own title blank again while extras are pending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const SECOND = 1396
    let resolveExtras!: (value: MediaExtras) => void
    const pendingExtras = new Promise<MediaExtras>((resolve) => {
      resolveExtras = resolve
    })
    let secondExtras!: (value: MediaExtras) => void
    const pendingSecond = new Promise<MediaExtras>((resolve) => {
      secondExtras = resolve
    })
    serveSeries(series(), noAvailability(KEY), undefined, () => pendingExtras)
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    server.use(
      http.get(`/api/catalog/series/${SECOND}`, () =>
        HttpResponse.json({ ...series(), id: SECOND, title: 'Breaking Bad', originalTitle: 'Breaking Bad' }),
      ),
      http.get(`/api/catalog/series/${SECOND}/extras`, async () => HttpResponse.json(await pendingSecond)),
      http.get(`/api/catalog/series/${SECOND}/seasons/1`, () =>
        HttpResponse.json({ ...seasonSummary(1, '2008-01-20', 1), seriesId: SECOND, episodes: [episode(1)] }),
      ),
      http.get(`/api/availability/series/${SECOND}/seasons/1`, () => HttpResponse.json(seasonAvailability(1, {}))),
      http.get(`/api/series-playback-states/${SECOND}`, () => HttpResponse.json({ episodes: [], upNext: null })),
    )
    const { router } = renderApp(`/series/${SEVERANCE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1, name: 'Severance' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600)
    })
    expect(within(heading).getByText('Severance')).not.toHaveClass('sr-only')
    resolveExtras({
      collection: null,
      directorFilms: [],
      externalRatings: [{ source: 'imdb', value: '8.7/10', url: 'https://www.imdb.com/title/tt11280740/' }],
      title: '葬送的芙莉莲',
    })
    expect(await screen.findByText('8.7/10')).toBeInTheDocument()

    await act(() => router.navigate(`/series/${SECOND}`))
    const next = await screen.findByRole('heading', { level: 1, name: 'Breaking Bad' })
    expect(within(next).getByText('Breaking Bad')).toHaveClass('sr-only')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(within(next).getByText('Breaking Bad')).toHaveClass('sr-only')
    secondExtras({ collection: null, directorFilms: [], externalRatings: [], title: '绝命毒师' })
    await waitFor(() => expect(next).toHaveTextContent('绝命毒师'))
  })

  it('shows each season’s own request status at the top without claiming another member’s request [spec: requests/shared-status]', async () => {
    serveSeries(
      series({
        seasons: [
          seasonSummary(1, '2022-02-18', 9),
          seasonSummary(2, '2025-01-17', 10),
          seasonSummary(3, '2026-01-17', 8),
        ],
      }),
      {
        ...noAvailability(KEY),
        state: 'requested',
        requests: [{ id: 'r-1', status: 'pending', seasonNumber: 1, rejectionReason: null }],
      },
    )
    serveSeason(
      1,
      [episode(1)],
      seasonAvailability(1, {
        state: 'requested',
        otherEpisodes: 'requested',
        request: { id: 'r-1', status: 'pending', seasonNumber: 1, rejectionReason: null },
      }),
    )
    serveSeason(3, [episode(1)], seasonAvailability(3, {}))

    const { router } = renderApp(`/series/${SEVERANCE}?s=3`, { role: 'user' })
    expect(await screen.findByRole('button', { name: 'Request' })).toBeInTheDocument()
    expect(screen.queryByText('Waiting for approval')).toBeNull()

    await act(() => router.navigate(`/series/${SEVERANCE}?s=1`))
    const waiting = await screen.findAllByText('Waiting for approval')
    const topWaiting = waiting.find((element) => element.hasAttribute('title'))
    expect(topWaiting).toHaveAttribute('title', 'This request is waiting for an administrator')
  })

  it('searches the indexers for the season in view when an administrator asks to [spec: search/release-search-dialog]', async () => {
    const queries: string[] = []
    serveSeries(series(), {
      ...noAvailability(KEY),
      state: 'available',
      seasons: [
        { seasonNumber: 1, episodeCount: 9 },
        { seasonNumber: 2, episodeCount: 6 },
      ],
    })
    serveSeason(1, [episode(1)], seasonAvailability(1, {}))
    serveSeason(2, [episode(1)], seasonAvailability(2, {}))
    server.use(
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
      http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/api/torrents', ({ request }) => {
        const params = new URL(request.url).searchParams
        queries.push(`${params.get('mediaKey')} season ${params.get('season')} q ${params.get('q')}`)
        return streamedSearch([release('s01', 'Severance.S01.1080p'), release('s02', 'Severance.S02.1080p')])
      }),
    )

    renderApp(`/series/${SEVERANCE}?s=2`, { role: 'admin' })

    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Search releases' }))

    expect(await screen.findByText('Severance.S02.1080p')).toBeInTheDocument()
    expect(queries).toContain(`tmdb:tv:${SEVERANCE} season 2 q null`)
    expect(screen.queryByText('Severance.S01.1080p')).toBeNull()
  })
})

function release(id: string, title: string): TorrentFull {
  return {
    id,
    links: { self: `/api/torrents/${id}` },
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'Knaben',
    size: 1_000,
    quality: { resolution: '1080p', source: 'webdl', codec: null, hdr: null, audio: null, tier: 'good', warnings: [] },
    availability: { tier: 'medium' },
    seeders: 10,
    leechers: 0,
    files: 1,
    publishDate: null,
    sourceType: 'torrent_url',
    infoUrl: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    resourceRef: 'torrent-ref:v1:opaque',
    resourceRefExpiresAt: '2099-01-01T00:00:00.000Z',
  }
}

function quotaProblem() {
  return {
    type: 'https://app.test/problems/request-quota-exceeded',
    title: 'Weekly quota used',
    status: 429,
    detail: 'You have used your 1 tv request for this week.',
    kind: 'tv',
    limit: 1,
    retryAt: '2026-12-05T08:30:00Z',
  }
}

function serveSeries(
  media: MediaDetails,
  availability: TitleAvailability | (() => TitleAvailability),
  playback: SeriesPlayback = { episodes: [], upNext: null },
  extras?: () => Promise<MediaExtras>,
) {
  const core: MediaDetails = { ...media, collection: null, directorFilms: [], externalRatings: undefined }
  follows = []
  followWrites = []
  const defaultExtras: MediaExtras = {
    collection: media.collection,
    directorFilms: media.directorFilms,
    externalRatings: media.externalRatings ?? [],
  }
  server.use(
    http.get(`/api/catalog/series/${media.id}`, () => HttpResponse.json(core)),
    http.get(`/api/catalog/series/${media.id}/extras`, async () =>
      HttpResponse.json(extras ? await extras() : defaultExtras),
    ),
    http.get(`/api/series-playback-states/${media.id}`, () => HttpResponse.json(playback)),
    http.get('/api/series-playback-states/:tmdbId/seasons/:season/episodes/:episode', () =>
      HttpResponse.json({
        positionSeconds: 0,
        durationSeconds: null,
        played: false,
        tracked: true,
        intro: null,
        credits: null,
      }),
    ),
    http.put('/api/series-playback-states/:tmdbId/seasons/:season/episodes/:episode', () =>
      HttpResponse.json({ tracked: true, played: false }),
    ),
    http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: 'web' })),
    http.get('/api/media-files/:fileId/subtitles', () => HttpResponse.json({ items: [] })),
    http.post('/api/media-files/:fileId/play-addresses', () =>
      HttpResponse.json(
        { url: 'https://app.test/api/play-addresses/t/e.mp4', expiresAt: '2026-12-02T12:00:00Z' },
        { status: 201 },
      ),
    ),
    http.get('/api/availability', () =>
      HttpResponse.json({ items: [typeof availability === 'function' ? availability() : availability] }),
    ),
    http.get('/api/subscriptions', () => HttpResponse.json(pageOf(follows))),
    http.get('/api/subscriptions/:key', ({ params }) => {
      const follow = follows.find((item) => item.subjectKey === decodeURIComponent(String(params.key)))
      return follow ? HttpResponse.json(follow) : HttpResponse.json({ title: 'Not followed' }, { status: 404 })
    }),
    http.put('/api/subscriptions/:key', async ({ request, params }) => {
      const subjectKey = decodeURIComponent(String(params.key))
      const body = (await request.json()) as Partial<Subscription>
      followWrites.push({ follow: subjectKey, ...body })
      const follow = seriesFollow(subjectKey, media.title, { mode: body.mode ?? 'notify' })
      follows = [follow]
      return HttpResponse.json(follow)
    }),
    http.patch('/api/subscriptions/:key', async ({ request, params }) => {
      const body = (await request.json()) as Partial<Subscription>
      followWrites.push({ change: decodeURIComponent(String(params.key)), ...body })
      follows = follows.map((follow) => ({ ...follow, ...body }))
      return HttpResponse.json(follows[0])
    }),
    http.delete('/api/subscriptions/:key', ({ params }) => {
      followWrites.push({ unfollow: decodeURIComponent(String(params.key)) })
      follows = []
      return new HttpResponse(null, { status: 204 })
    }),
  )
}

let follows: Subscription[] = []
let followWrites: unknown[] = []

function seriesFollow(subjectKey: string, title: string, extra: Partial<Subscription> = {}): Subscription {
  return {
    id: `s-${subjectKey}`,
    subject: 'series',
    subjectKey,
    mode: 'notify',
    scope: null,
    bookFormats: null,
    title,
    subtitle: null,
    imageUrl: null,
    newCount: 0,
    createdAt: '2026-12-04T00:00:00Z',
    ...extra,
  }
}

function serveSeason(seasonNumber: number, episodes: MediaEpisode[], availability: SeasonAvailability) {
  const details: MediaSeasonDetails = {
    ...seasonSummary(seasonNumber, '2022-02-18', episodes.length),
    seriesId: SEVERANCE,
    episodes,
  }
  server.use(
    http.get(`/api/catalog/series/${SEVERANCE}/seasons/${seasonNumber}`, () => HttpResponse.json(details)),
    http.get(`/api/availability/series/${SEVERANCE}/seasons/${seasonNumber}`, () => HttpResponse.json(availability)),
  )
}

function seasonSummary(seasonNumber: number, airDate: string | null, episodeCount: number): MediaSeasonSummary {
  return {
    id: seasonNumber,
    seasonNumber,
    title: `Season ${seasonNumber}`,
    overview: '',
    posterUrl: null,
    airDate,
    episodeCount,
    rating: null,
  }
}

function series(overrides: Partial<MediaDetails> = {}): MediaDetails {
  return {
    id: SEVERANCE,
    kind: 'tv',
    title: 'Severance',
    originalTitle: 'Severance',
    overview: 'Mark leads a team of office workers.',
    posterUrl: null,
    backdropUrl: null,
    releaseYear: '2022',
    rating: 8.4,
    genres: ['Drama'],
    aliases: [],
    englishTitle: 'Severance',
    tagline: null,
    status: 'Ended',
    homepage: null,
    runtime: null,
    language: 'en',
    country: null,
    director: null,
    directorId: null,
    writers: [],
    cast: [],
    watch: null,
    videos: [],
    images: [],
    logoUrl: null,
    collection: null,
    directorFilms: [],
    recommendations: [],
    similar: [],
    seasons: [
      seasonSummary(1, '2022-02-18', 9),
      seasonSummary(2, '2025-01-17', 10),
      { ...seasonSummary(3, null, 0), episodeCount: null },
    ],
    releaseInfo: null,
    ids: { tmdb: String(SEVERANCE), imdb: null, tvdb: null },
    ...overrides,
  }
}

function episode(episodeNumber: number, airDate = '2025-01-17'): MediaEpisode {
  return {
    id: episodeNumber,
    episodeNumber,
    title: `Chapter ${episodeNumber}`,
    overview: '',
    stillUrl: null,
    airDate,
    runtime: '52m',
    rating: null,
  }
}

function seasonAvailability(seasonNumber: number, overrides: Partial<SeasonAvailability>): SeasonAvailability {
  return {
    mediaKey: KEY,
    seasonNumber,
    state: 'none',
    episodes: [],
    otherEpisodes: 'none',
    unplacedFiles: [],
    downloads: [],
    request: null,
    ...overrides,
  }
}

const mp4: MediaFileTech = {
  container: 'mp4',
  videoCodec: 'h264',
  audioCodec: 'aac',
  audioChannels: '5.1',
  hdr: null,
  bitDepth: null,
}

function version(id: string, seasonNumber: number, episodeNumber: number): MediaVersion {
  const stream = `/api/media-files/${id}/stream`
  return {
    id,
    fileName: `Severance.S0${seasonNumber}E0${episodeNumber}.1080p.WEB-DL.mp4`,
    sizeBytes: 2_000_000_000,
    quality: { resolution: '1080p', source: 'webdl' },
    tech: mp4,
    seasonNumber,
    episodeNumber,
    locations: [{ fileId: id, storageId: 's-1', storageName: 'Google Drive', links: { stream } }],
    links: { stream },
  }
}

function browserPlaysMp4() {
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type) =>
    type === 'video/mp4; codecs="avc1.640028, mp4a.40.2"' ? 'probably' : '',
  )
}

function requestSummary(seasonNumber: number): RequestSummary {
  const now = new Date().toISOString()
  return {
    id: `r-${seasonNumber}`,
    mediaKey: KEY,
    bookFormat: null,
    subscriptionId: null,
    kind: 'tv',
    seasonNumber,
    title: 'Severance',
    year: '2022',
    imageUrl: null,
    status: 'pending',
    stage: 'pending',
    rejectionReason: null,
    requester: { id: 'user-1', name: 'Test User' },
    download: null,
    fulfilmentMessage: null,
    fulfilmentDetail: null,
    nextSearchAt: null,
    nextAirDate: null,
    createdAt: now,
    updatedAt: now,
  }
}
