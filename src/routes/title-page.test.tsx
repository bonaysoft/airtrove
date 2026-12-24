import type { PlayerKind } from '@shared/types/library'
import type { MediaDetails, MediaSearchItem } from '@shared/types/metadata'
import type { LibraryStateItem, PlaybackState } from '@shared/types/shelf'
import type {
  AvailabilityDownload,
  MediaExtras,
  MediaFileTech,
  MediaVersion,
  TitleAvailability,
} from '@shared/types/views'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import i18n from '@/app/i18n'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { withPage } from '@/test/pages'
import { noAvailability, renderApp } from '@/test/render-app'

const DUNE = 693134

describe('title page', () => {
  afterEach(() => vi.restoreAllMocks())

  it('plays a film in the library, in the chosen version [spec: title/play-from-library]', async () => {
    browserPlaysMp4()
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [
        version('f-1080', '1080p', 'webdl', 6_550_000_000, mp4),
        version('f-720', '720p', 'webdl', 2_100_000_000, mp4),
      ],
    })
    const { router } = renderApp(`/movies/${DUNE}`, { role: 'user' })

    const play = await screen.findByRole('link', { name: 'Play' })
    expect(play).toHaveAttribute('href', `/watch/movie/${DUNE}?file=f-1080`)
    const chip = screen.getByRole('button', { name: 'Choose a version' })
    expect(chip).toHaveTextContent('1080p · WEB-DL')
    expect(chip).toHaveTextContent('2 versions')

    fireEvent.click(chip)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /720p/ }))
    await waitFor(() => expect(play).toHaveAttribute('href', `/watch/movie/${DUNE}?file=f-720`))

    fireEvent.click(play)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/watch/movie/${DUNE}`))
    const video = await screen.findByLabelText('Dune: Part Two', { selector: 'video' })
    expect(video).toHaveAttribute('src', '/api/media-files/f-720/stream')
  })

  it('defaults to the best version the browser plays, and lists copies in two storages as one version [spec: title/default-version]', async () => {
    browserPlaysMp4()
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [
        version('f-4k', '2160p', 'remux', 62_600_000_000, remux, ['Google Drive', 'OneDrive']),
        version('f-1080', '1080p', 'webdl', 6_550_000_000, mp4),
      ],
    })
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const play = await screen.findByRole('link', { name: 'Play' })
    expect(play).toHaveAttribute('href', `/watch/movie/${DUNE}?file=f-1080`)
    fireEvent.click(screen.getByRole('button', { name: 'Choose a version' }))
    const rows = await screen.findAllByRole('menuitemradio')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('4K HDR')
    expect(rows[0]).toHaveTextContent('REMUX')
    expect(rows[0]).toHaveTextContent('External player')
    expect(rows[0]).toHaveTextContent('MKV · HEVC 10bit · Dolby Vision · TrueHD 7.1')
    expect(within(rows[0] as HTMLElement).getByText('Google Drive')).toBeInTheDocument()
    expect(within(rows[0] as HTMLElement).getByText('OneDrive')).toBeInTheDocument()
    expect(rows[0]).toHaveTextContent('2 identical copies; the available one is used')
    expect(rows[1]).toHaveTextContent('Plays in browser')
    expect(rows[1]).toHaveTextContent('MP4 · H.264 · AAC 5.1')
  })

  it('turns Play into Play in IINA for a version the browser cannot play [spec: title/external-player]', async () => {
    browserPlaysMp4()
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [version('f-4k', '2160p', 'remux', 62_600_000_000, remux, ['Google Drive', 'OneDrive'])],
    })
    const addressed: string[] = []
    server.use(
      http.post('/api/media-files/:fileId/play-addresses', ({ params }) => {
        addressed.push(String(params.fileId))
        return HttpResponse.json(
          {
            url: `https://app.test/api/play-addresses/t-${params.fileId}/Dune.mkv`,
            expiresAt: '2026-12-02T12:00:00Z',
          },
          { status: 201 },
        )
      }),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const external = await screen.findByRole('link', { name: 'Play in IINA' })
    expect(external).toHaveAttribute(
      'href',
      `iina://open?url=${encodeURIComponent('https://app.test/api/play-addresses/t-f-4k/Dune.mkv')}`,
    )
    expect(addressed).toEqual(['f-4k'])
    expect(screen.queryByRole('link', { name: 'Play' })).toBeNull()
  })

  it('switches the default player from the menu beside Play, and remembers it [spec: playback/player-switch]', async () => {
    browserPlaysMp4()
    let saved: PlayerKind = 'web'
    const writes: PlayerKind[] = []
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [version('f-1080', '1080p', 'webdl', 6_550_000_000, mp4)],
    })
    server.use(
      http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: saved })),
      http.put('/api/account/player-preferences', async ({ request }) => {
        saved = ((await request.json()) as { defaultPlayer: PlayerKind }).defaultPlayer
        writes.push(saved)
        return HttpResponse.json({ defaultPlayer: saved })
      }),
    )
    const first = renderApp(`/movies/${DUNE}`, { role: 'user' })

    expect(await screen.findByRole('link', { name: 'Play' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Choose a player' }))
    const players = await screen.findAllByRole('menuitemradio')
    expect(players.map((item) => item.textContent)).toEqual([
      'Play in the browser',
      'Play in IINA',
      'Play in VLC',
      'Play in Infuse',
    ])
    expect(players[0]).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitem', { name: 'Copy play address' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Watch on other devices…' })).toBeInTheDocument()
    fireEvent.click(players[3] as HTMLElement)

    const infuse = await screen.findByRole('link', { name: 'Play in Infuse' })
    await waitFor(() =>
      expect(infuse).toHaveAttribute(
        'href',
        `infuse://x-callback-url/play?url=${encodeURIComponent('https://app.test/api/play-addresses/t-f-1080/Dune.mkv')}`,
      ),
    )
    expect(writes).toEqual(['infuse'])
    first.unmount()

    renderApp(`/movies/${DUNE}`, { role: 'user' })
    expect(await screen.findByRole('link', { name: 'Play in Infuse' })).toBeInTheDocument()
  })

  it('disables the browser for a version it cannot play, falling back to IINA [spec: playback/player-switch]', async () => {
    browserPlaysMp4()
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [version('f-4k', '2160p', 'remux', 62_600_000_000, remux)],
    })
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    expect(await screen.findByRole('link', { name: 'Play in IINA' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Choose a player' }))
    const browser = await screen.findByRole('menuitemradio', { name: /Play in the browser/ })
    expect(browser).toHaveTextContent('Not for this version')
    expect(browser).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Play in IINA' })).toHaveAttribute('aria-checked', 'true')
  })

  it('offers Play for every version in Jellyfin Desktop, and names it instead of the browser', async () => {
    browserPlaysMp4()
    const desktop = window as { NativeShell?: unknown; apiPromise?: unknown }
    desktop.NativeShell = {}
    desktop.apiPromise = new Promise(() => {})
    onTestFinished(() => {
      delete desktop.NativeShell
      delete desktop.apiPromise
    })
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [
        version('f-4k', '2160p', 'remux', 62_600_000_000, remux),
        version('f-1080', '1080p', 'webdl', 6_550_000_000, mp4),
      ],
    })
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const play = await screen.findByRole('link', { name: 'Play' })
    expect(play).toHaveAttribute('href', `/watch/movie/${DUNE}?file=f-4k`)
    fireEvent.click(screen.getByRole('button', { name: 'Choose a version' }))
    expect(await screen.findByText('2 versions · the highest quality is the default')).toBeInTheDocument()
    for (const row of screen.getAllByRole('menuitemradio')) expect(row).toHaveTextContent('Plays here')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a player' }))
    expect(await screen.findByRole('menuitemradio', { name: 'Play in Jellyfin Desktop' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.queryByText(/browser/i)).toBeNull()
  })

  it('offers Resume with the time left for a film watched part way [spec: playback/resume]', async () => {
    browserPlaysMp4()
    serveTitle(
      details(),
      {
        ...noAvailability(`tmdb:movie:${DUNE}`),
        state: 'available',
        versions: [version('f-1080', '1080p', 'webdl', 6_550_000_000, mp4)],
      },
      { playback: { positionSeconds: 46 * 60, durationSeconds: 124 * 60, tracked: true } },
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const resume = await screen.findByRole('link', { name: 'Resume · 1 h 18 min left' })
    expect(resume).toHaveAttribute('href', `/watch/movie/${DUNE}?file=f-1080`)
  })

  it('plays a film while it downloads for the member who may watch it', async () => {
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'downloading',
      downloads: [download({ progress: 0.62, playable: true })],
    })
    server.use(
      http.get('/api/downloads/dl-1/files', () =>
        HttpResponse.json({
          items: [
            {
              fileIdx: 0,
              path: 'Dune/sample.mkv',
              sizeBytes: 10,
              links: { stream: '/api/downloads/dl-1/files/0/stream' },
            },
            {
              fileIdx: 1,
              path: 'Dune/Dune.mkv',
              sizeBytes: 9_000,
              links: { stream: '/api/downloads/dl-1/files/1/stream' },
            },
          ],
        }),
      ),
    )
    const first = renderApp(`/movies/${DUNE}`, { role: 'user' })
    const playNow = await screen.findByRole('link', { name: /^Play now · 62%/ })
    fireEvent.click(playNow)
    await waitFor(() => expect(first.router.state.location.pathname).toBe(`/watch/movie/${DUNE}`))
    const video = await screen.findByLabelText('Dune: Part Two', { selector: 'video' })
    expect(video).toHaveAttribute('src', '/api/downloads/dl-1/files/1/stream')
    first.unmount()

    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'downloading',
      downloads: [download({ progress: 0.4, playable: false })],
    })
    renderApp(`/movies/${DUNE}`, { role: 'user' })
    expect(await screen.findByText('Arriving · 40%')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /^Play now/ })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Play' })).toBeNull()
  })

  it('waits for approval or a release, and offers Get it for a film nobody asked for [spec: title/waiting-and-get]', async () => {
    for (const [status, label] of [
      ['pending', 'Waiting for approval'],
      ['approved', 'Waiting for release'],
    ] as const) {
      serveTitle(details(), {
        ...noAvailability(`tmdb:movie:${DUNE}`),
        state: 'requested',
        requests: [{ id: 'r-1', status, seasonNumber: null, rejectionReason: null }],
      })
      const view = renderApp(`/movies/${DUNE}`, { role: 'user' })
      const badge = await screen.findByText(label)
      expect(badge).toBeInTheDocument()
      if (status === 'pending') expect(badge).toHaveAttribute('title', 'This request is waiting for an administrator')
      expect(screen.queryByRole('link', { name: 'Play' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Request' })).toBeNull()
      view.unmount()
    }

    const posted: unknown[] = []
    serveTitle(details(), noAvailability(`tmdb:movie:${DUNE}`))
    server.use(
      http.post('/api/requests', async ({ request }) => {
        posted.push(await request.json())
        return HttpResponse.json({ id: 'r-2' }, { status: 201 })
      }),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    await waitFor(() => expect(posted).toEqual([{ mediaKey: `tmdb:movie:${DUNE}` }]))
  })

  it('says beside Get it why the weekly quota refused the film [spec: users/quota-at-control]', async () => {
    serveTitle(details(), noAvailability(`tmdb:movie:${DUNE}`))
    const toastError = vi.spyOn(await import('sonner').then((module) => module.toast), 'error')
    server.use(
      http.post('/api/requests', () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/request-quota-exceeded',
            status: 429,
            detail: 'You have used your 0 movie requests for this week.',
            kind: 'movie',
            limit: 0,
            retryAt: null,
          },
          { status: 429 },
        ),
      ),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Your administrator allows you no film requests.')
    expect(toastError).not.toHaveBeenCalled()
  })

  it('switches the save mark through want to watch, watched and unsaved [spec: saved/marks]', async () => {
    serveTitle(details(), noAvailability(`tmdb:movie:${DUNE}`))
    let state: LibraryStateItem | null = null
    const writes: string[] = []
    server.use(
      http.get('/api/library/states', () => HttpResponse.json(paged({ items: state ? [state] : [] }))),
      http.put('/api/library/items/:key', async ({ request }) => {
        const { status } = (await request.json()) as { status: 'saved' | 'watched' }
        writes.push(status)
        const now = '2026-12-02T00:00:00.000Z'
        state = {
          mediaKey: `tmdb:movie:${DUNE}`,
          id: DUNE,
          kind: 'movie',
          savedAt: now,
          watchedAt: status === 'watched' ? now : null,
          updatedAt: now,
        }
        return HttpResponse.json(state)
      }),
      http.delete('/api/library/items/:key', () => {
        writes.push('removed')
        state = null
        return HttpResponse.json({ mediaKey: `tmdb:movie:${DUNE}`, kind: 'movie' })
      }),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Want to watch' }))
    const want = await screen.findByRole('button', { name: 'Want to watch' })

    fireEvent.click(want)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Watched' }))
    const watched = await screen.findByRole('button', { name: 'Watched' })

    fireEvent.click(watched)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
    expect(await screen.findByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(writes).toEqual(['saved', 'watched', 'removed'])
  })

  it('shows the logo art, the collection, the cast and the director’s other films [spec: title/rows, collections/title-series-row]', async () => {
    serveTitle(
      details({
        logoUrl: 'https://image.tmdb.org/t/p/w500/logo.png',
        director: 'Denis Villeneuve',
        directorId: 137427,
        cast: [{ id: 1, name: 'Timothée Chalamet', role: 'Paul Atreides', portraitUrl: null }],
        collection: {
          id: 726871,
          name: 'Dune Collection',
          parts: [summary(438631, 'Dune', '2021'), summary(DUNE, 'Dune: Part Two', '2024')],
        },
        directorFilms: [summary(329865, 'Arrival', '2016')],
      }),
      noAvailability(`tmdb:movie:${DUNE}`),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1 })
    expect(await within(heading).findByRole('img', { name: 'Dune: Part Two' })).toHaveAttribute(
      'src',
      'https://image.tmdb.org/t/p/w500/logo.png',
    )
    const collection = await screen.findByRole('region', { name: 'Dune Collection · 2 films' })
    expect(
      within(collection)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/collections/tmdb/726871', '/movies/438631', `/movies/${DUNE}`])
    expect(within(collection).getByRole('link', { name: 'View collection' })).toHaveAttribute(
      'href',
      '/collections/tmdb/726871',
    )
    expect(within(collection).getByText('Part 1 · 2021')).toBeInTheDocument()
    expect(within(collection).getByText('Part 2 · 2024 · This film')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Cast' })).getByText('Timothée Chalamet')).toBeInTheDocument()
    expect(
      within(await screen.findByRole('region', { name: 'More from Denis Villeneuve' })).getByText('Arrival'),
    ).toBeInTheDocument()
  })

  it('shows main details while extras are pending, then renders ratings, collection and director films as they arrive [spec: title/core-first]', async () => {
    let resolveExtras!: (value: MediaExtras) => void
    const pendingExtras = new Promise<MediaExtras>((resolve) => {
      resolveExtras = resolve
    })
    serveTitle(
      details({
        overview: 'Paul Atreides unites with the Fremen.',
        backdropUrl: 'https://image.tmdb.org/t/p/w780/dune-backdrop.jpg',
        director: 'Denis Villeneuve',
        directorId: 137427,
        cast: [{ id: 1, name: 'Timothée Chalamet', role: 'Paul Atreides', portraitUrl: null }],
      }),
      noAvailability(`tmdb:movie:${DUNE}`),
      { extras: () => pendingExtras },
    )

    renderApp(`/movies/${DUNE}`, { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Dune: Part Two' })).toBeInTheDocument()
    expect(screen.getByText('Paul Atreides unites with the Fremen.')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Request' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /Dune Collection/ })).toBeNull()
    expect(screen.queryByRole('region', { name: /More from Denis Villeneuve/ })).toBeNull()
    expect(screen.queryByText('8.5/10')).toBeNull()

    resolveExtras({
      collection: {
        id: 726871,
        name: 'Dune Collection',
        parts: [summary(438631, 'Dune', '2021'), summary(DUNE, 'Dune: Part Two', '2024')],
      },
      directorFilms: [summary(329865, 'Arrival', '2016')],
      externalRatings: [{ source: 'imdb', value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' }],
      logoUrl: 'https://assets.fanart.tv/dune.png',
    })

    expect(await screen.findByRole('region', { name: 'Dune Collection · 2 films' })).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'More from Denis Villeneuve' })).toBeInTheDocument()
    expect(screen.getByText('8.5/10')).toBeInTheDocument()
    expect(
      within(screen.getByRole('heading', { level: 1 })).getByRole('img', { name: 'Dune: Part Two' }),
    ).toHaveAttribute('src', 'https://assets.fanart.tv/dune.png')
  })

  it('sends the core extrasContext as context on the extras request and omits it when core has none', async () => {
    const seen: Array<string | null> = []
    const defaultExtras: MediaExtras = { collection: null, directorFilms: [], externalRatings: [] }
    const capture = () =>
      server.use(
        http.get(`/api/catalog/movies/${DUNE}/extras`, ({ request }) => {
          seen.push(new URL(request.url).searchParams.get('context'))
          return HttpResponse.json(defaultExtras)
        }),
      )

    serveTitle(details({ extrasContext: '{"title":"Dune: Part Two"}' }), noAvailability(`tmdb:movie:${DUNE}`))
    capture()
    const first = renderApp(`/movies/${DUNE}`, { role: 'user' })
    await waitFor(() => expect(seen).toEqual(['{"title":"Dune: Part Two"}']))
    first.unmount()

    seen.length = 0
    serveTitle(details(), noAvailability(`tmdb:movie:${DUNE}`))
    capture()
    renderApp(`/movies/${DUNE}`, { role: 'user' })
    await waitFor(() => expect(seen).toEqual([null]))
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
    serveTitle(
      details({ title: 'Sousou no Frieren', originalTitle: '葬送のフリーレン' }),
      noAvailability(`tmdb:movie:${DUNE}`),
      { extras: () => pendingExtras },
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1, name: 'Sousou no Frieren' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600)
    })
    expect(heading).toHaveTextContent('Sousou no Frieren')
    expect(within(heading).getByText('Sousou no Frieren')).not.toHaveClass('sr-only')

    resolveExtras({
      collection: null,
      directorFilms: [],
      externalRatings: [{ source: 'imdb', value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' }],
      title: '葬送的芙莉莲',
    })
    expect(await screen.findByText('8.5/10')).toBeInTheDocument()
    const after = screen.getByRole('heading', { level: 1 })
    expect(after).toHaveTextContent('Sousou no Frieren')
    expect(after).not.toHaveTextContent('葬送的芙莉莲')
    expect(screen.queryByText('葬送的芙莉莲')).toBeNull()
  })

  it('replaces a title painted from another language’s placeholder when the new language’s details arrive', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    let releaseChinese!: () => void
    const chinesePending = new Promise<void>((resolve) => {
      releaseChinese = resolve
    })
    const english = details({ title: 'Dune: Part Two', originalTitle: 'Dune: Part Two' })
    const chinese = details({ title: '沙丘2', originalTitle: 'Dune: Part Two' })
    serveTitle(english, noAvailability(`tmdb:movie:${DUNE}`))
    server.use(
      http.get(`/api/catalog/movies/${DUNE}`, async ({ request }) => {
        const language = new URL(request.url).searchParams.get('language')
        if (language === 'zh-CN') {
          await chinesePending
          return HttpResponse.json(chinese)
        }
        return HttpResponse.json(english)
      }),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const heading = await screen.findByRole('heading', { level: 1, name: 'Dune: Part Two' })
    await waitFor(() => expect(within(heading).getByText('Dune: Part Two')).not.toHaveClass('sr-only'))
    await interfaceLanguage('zh-CN')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600)
    })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Dune: Part Two')
    releaseChinese()
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('沙丘2'))
  })

  it('adds a film in the library to a playlist from More [spec: playlists/add-from-title]', async () => {
    browserPlaysMp4()
    serveTitle(details(), {
      ...noAvailability(`tmdb:movie:${DUNE}`),
      state: 'available',
      versions: [version('f-1080', '1080p', 'webdl', 6_550_000_000, mp4)],
    })
    const added: unknown[] = []
    const created: unknown[] = []
    server.use(
      http.get('/api/playlists', () =>
        HttpResponse.json(
          withPage({
            items: [
              {
                id: 'pl-1',
                name: 'Weekend',
                videoCount: 2,
                audioCount: 0,
                covers: [],
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ],
          }),
        ),
      ),
      http.post('/api/playlists/:id/entries', async ({ request, params }) => {
        added.push({ id: params.id, ...((await request.json()) as object) })
        return HttpResponse.json(playlistDetails(String(params.id), 'Weekend'), { status: 201 })
      }),
      http.post('/api/playlists', async ({ request }) => {
        created.push(await request.json())
        return HttpResponse.json(playlistDetails('pl-2', 'Dune night'), { status: 201 })
      }),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to playlist…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add to playlist' })
    fireEvent.click(await within(dialog).findByRole('button', { name: /Weekend/ }))
    await waitFor(() => expect(added).toEqual([{ id: 'pl-1', titles: [{ kind: 'movie', tmdbId: DUNE }] }]))
    expect(await screen.findByText('Added to “Weekend”')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to playlist…' }))
    fireEvent.click(await screen.findByRole('button', { name: 'New playlist' }))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Dune night' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(created).toEqual([{ name: 'Dune night', titles: [{ kind: 'movie', tmdbId: DUNE }] }]))
  })

  it('offers no playlist for a film the library does not hold', async () => {
    serveTitle(details(), noAvailability(`tmdb:movie:${DUNE}`))
    renderApp(`/movies/${DUNE}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(await screen.findByRole('menuitem', { name: 'Open on TMDB' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add to playlist…' })).toBeNull()
  })

  it('explains a busy metadata service in the member’s own language [spec: metadata/busy-localised]', async () => {
    await interfaceLanguage('zh-CN')
    server.use(
      http.get(`/api/catalog/movies/${DUNE}`, () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/metadata-busy',
            title: 'The metadata service is busy',
            status: 503,
            detail: 'Metadata is busy right now; try again shortly.',
            retryAfter: 60,
          },
          { status: 503 },
        ),
      ),
    )
    renderApp(`/movies/${DUNE}`, { role: 'user' })

    const zh = i18n.getFixedT('zh-CN')
    expect(await screen.findByText(zh('requestMetadataUnavailable'))).toBeInTheDocument()
    expect(screen.queryByText('Metadata is busy right now; try again shortly.')).toBeNull()
  })
})

function playlistDetails(id: string, name: string) {
  return {
    id,
    name,
    videoCount: 1,
    audioCount: 0,
    covers: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    entries: [],
    runtimeSeconds: null,
  }
}

function serveTitle(
  media: MediaDetails,
  availability: TitleAvailability,
  options: { playback?: Partial<PlaybackState>; player?: PlayerKind; extras?: () => Promise<MediaExtras> } = {},
) {
  const core: MediaDetails = { ...media, collection: null, directorFilms: [], externalRatings: undefined }
  const defaultExtras: MediaExtras = {
    collection: media.collection,
    directorFilms: media.directorFilms,
    externalRatings: media.externalRatings ?? [],
  }
  server.use(
    http.get(`/api/catalog/movies/${media.id}`, () => HttpResponse.json(core)),
    http.get(`/api/catalog/movies/${media.id}/extras`, async () =>
      HttpResponse.json(options.extras ? await options.extras() : defaultExtras),
    ),
    http.get('/api/availability', () => HttpResponse.json({ items: [availability] })),
    http.get('/api/movie-playback-states/:tmdbId', () =>
      HttpResponse.json({
        positionSeconds: 0,
        durationSeconds: null,
        played: false,
        tracked: false,
        intro: null,
        credits: null,
        ...options.playback,
      } satisfies PlaybackState),
    ),
    http.put('/api/movie-playback-states/:tmdbId', () => HttpResponse.json({ tracked: true, played: false })),
    http.get('/api/account/player-preferences', () => HttpResponse.json({ defaultPlayer: options.player ?? 'web' })),
    http.get('/api/media-files/:fileId/subtitles', () => HttpResponse.json({ items: [] })),
    http.post('/api/media-files/:fileId/play-addresses', ({ params }) =>
      HttpResponse.json(
        {
          url: `https://app.test/api/play-addresses/t-${params.fileId}/Dune.mkv`,
          expiresAt: '2026-12-02T12:00:00Z',
        },
        { status: 201 },
      ),
    ),
  )
}

function summary(id: number, title: string, releaseYear: string): MediaSearchItem {
  return {
    id,
    kind: 'movie',
    title,
    originalTitle: title,
    overview: '',
    posterUrl: null,
    backdropUrl: null,
    releaseYear,
    rating: 8.2,
    genres: [],
  }
}

function details(overrides: Partial<MediaDetails> = {}): MediaDetails {
  return {
    ...summary(DUNE, 'Dune: Part Two', '2024'),
    aliases: [],
    englishTitle: 'Dune: Part Two',
    tagline: null,
    status: null,
    homepage: null,
    runtime: '2h 46m',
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
    seasons: [],
    releaseInfo: null,
    ids: { tmdb: String(DUNE), imdb: null, tvdb: null },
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
const remux: MediaFileTech = {
  container: 'mkv',
  videoCodec: 'hevc',
  audioCodec: 'truehd',
  audioChannels: '7.1',
  hdr: 'dv',
  bitDepth: 10,
}

function browserPlaysMp4() {
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type) =>
    type === 'video/mp4; codecs="avc1.640028, mp4a.40.2"' ? 'probably' : '',
  )
}

async function interfaceLanguage(language: 'en-US' | 'zh-CN') {
  server.use(http.put('/api/account/interface-language', () => new HttpResponse(null, { status: 204 })))
  window.localStorage.setItem('language', language)
  await i18n.changeLanguage(language)
}

function version(
  id: string,
  resolution: string,
  source: string,
  sizeBytes: number,
  tech: MediaFileTech,
  storages = ['Google Drive'],
): MediaVersion {
  const stream = `/api/media-files/${id}/stream`
  return {
    id,
    fileName: `Dune.Part.Two.${resolution}.${source}.${tech.container}`,
    sizeBytes,
    quality: { resolution, source },
    tech,
    seasonNumber: null,
    episodeNumber: null,
    locations: storages.map((storageName, index) => ({
      fileId: index === 0 ? id : `${id}-${index}`,
      storageId: `s-${index}`,
      storageName,
      links: { stream: index === 0 ? stream : `/api/media-files/${id}-${index}/stream` },
    })),
    links: { stream },
  }
}

function download({ progress, playable }: { progress: number; playable: boolean }): AvailabilityDownload {
  return {
    id: 'dl-1',
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 1,
    totalBytes: 2,
    progress,
    playable,
    links: playable ? { files: '/api/downloads/dl-1/files' } : null,
  }
}
