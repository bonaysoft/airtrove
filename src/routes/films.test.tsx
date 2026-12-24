import type { LibraryTitle, LibraryTitles } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { LibraryStateItem } from '@shared/types/shelf'
import type { Subscription } from '@shared/types/subscriptions'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { pageOf } from '@/test/pages'
import { renderApp } from '@/test/render-app'

function media(id: number, title: string, kind: 'movie' | 'tv' = 'movie', genres: string[] = []): MediaSearchItem {
  return {
    id,
    kind,
    title,
    originalTitle: title,
    overview: '',
    posterUrl: `https://image.tmdb.org/t/p/w342/${id}.jpg`,
    backdropUrl: null,
    releaseYear: '2024',
    rating: 7.9,
    genres,
  }
}

function libraryTitle(item: MediaSearchItem, anime = false): LibraryTitle {
  return {
    mediaKey: `tmdb:${item.kind}:${item.id}`,
    kind: item.kind,
    id: item.id,
    addedAt: '2026-12-01T00:00:00.000Z',
    anime,
    media: item,
  }
}

function page(items: MediaSearchItem[], pageNumber = 1, totalPages = 1) {
  return { items, pagination: { page: pageNumber, pageSize: 20, totalItems: items.length, totalPages } }
}

function posterTitles(region: HTMLElement): string[] {
  return within(region)
    .getAllByRole('link')
    .map((link) => link.querySelector('b')?.textContent ?? '')
}

describe('Films & Series → Library', () => {
  it('lists the drive and filters it by kind, keeping the choice in the address [spec: library/kind-filter]', async () => {
    const dune = media(693134, 'Dune: Part Two', 'movie', ['Science Fiction'])
    const shogun = media(126308, 'Shōgun', 'tv', ['Drama'])
    const frieren = media(209867, 'Frieren', 'tv', ['Animation'])
    const asked: URL[] = []
    server.use(
      http.get('/api/library-titles', ({ request }) => {
        const url = new URL(request.url)
        asked.push(url)
        const kind = url.searchParams.get('kind')
        const all = [libraryTitle(dune), libraryTitle(shogun), libraryTitle(frieren, true)]
        const items = all.filter(
          (item) =>
            kind === 'all' ||
            (kind === 'anime' ? item.anime : !item.anime && item.kind === (kind === 'movie' ? 'movie' : 'tv')),
        )
        return HttpResponse.json(paged({ items, genres: ['Drama'] } satisfies LibraryTitles))
      }),
    )
    const { router } = renderApp('/films', { role: 'user' })

    const grid = await screen.findByRole('region', { name: 'Library' })
    expect(posterTitles(grid)).toEqual(['Dune: Part Two', 'Shōgun', 'Frieren'])
    expect(screen.getByText('3 titles')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Library', current: 'page' })).toHaveAttribute('href', '/films')
    expect(asked.at(-1)?.searchParams.get('orderBy')).toBe('addedAt desc')

    fireEvent.click(screen.getByRole('button', { name: 'Anime' }))
    await waitFor(() => expect(posterTitles(screen.getByRole('region', { name: 'Library' }))).toEqual(['Frieren']))
    expect(router.state.location.search).toBe('?kind=anime')
    expect(screen.getByText('1 title')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Series' }))
    await waitFor(() => expect(posterTitles(screen.getByRole('region', { name: 'Library' }))).toEqual(['Shōgun']))
    expect(router.state.location.search).toBe('?kind=tv')

    fireEvent.click(screen.getByRole('button', { name: 'Genre' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Drama' }))
    await waitFor(() => expect(router.state.location.search).toBe('?kind=tv&genre=Drama'))
    expect(asked.at(-1)?.searchParams.get('genre')).toBe('Drama')
    expect(screen.getByRole('button', { name: 'Genre' })).toHaveTextContent('Genre: Drama')
  })

  it('reads titles the catalog has not ingested from TMDB, and redirects to Discover when the library is empty [spec: library/empty-opens-discover]', async () => {
    server.use(
      http.get('/api/library-titles', () =>
        HttpResponse.json(paged({ items: [libraryTitle(media(550, 'Fight Club'))], genres: [] })),
      ),
    )
    const first = renderApp('/films', { role: 'user' })
    expect(await screen.findByText('Fight Club')).toBeInTheDocument()
    first.unmount()

    server.use(
      http.get('/api/library-titles', () => HttpResponse.json(paged({ items: [], genres: [] }))),
      http.get('/api/charts/:chart/entries', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/api/catalog/genres', () => HttpResponse.json({ items: [] })),
      http.get('/api/catalog/:resource', () => HttpResponse.json(page([]))),
    )
    const empty = renderApp('/films', { role: 'user' })
    await waitFor(() => expect(empty.router.state.location.pathname).toBe('/films/discover'))
    empty.unmount()

    const filtered = renderApp('/films?kind=movie', { role: 'user' })
    expect(await screen.findByText(/Nothing in the library matches/)).toBeInTheDocument()
    expect(filtered.router.state.location.pathname).toBe('/films')
  })

  it('puts only the rating and the save mark on a poster [spec: films/poster-marks]', async () => {
    server.use(
      http.get('/api/library-titles', () =>
        HttpResponse.json(paged({ items: [libraryTitle(media(693134, 'Dune: Part Two'))], genres: [] })),
      ),
    )
    renderApp('/films', { role: 'user' })
    const grid = await screen.findByRole('region', { name: 'Library' })
    const poster = within(grid).getByRole('link').parentElement as HTMLElement
    expect(within(poster).getByText('7.9')).toBeInTheDocument()
    expect(
      within(poster)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Save'])
    expect(poster.querySelector('[role="progressbar"], progress')).toBeNull()
  })
})

describe('Films & Series → Discover', () => {
  it('shows TMDB charts, turns into a grid once filtered, and clears back [spec: films/discover-charts-and-grid]', async () => {
    const asked: URL[] = []
    server.use(
      http.get('/api/charts/:chart/entries', ({ params }) =>
        HttpResponse.json({
          items: [{ rank: 1, item: media(params.chart === 'series-popular' ? 2 : 1, `${params.chart} pick`) }],
          pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.get('/api/catalog/genres', ({ request }) =>
        HttpResponse.json({
          items:
            new URL(request.url).searchParams.get('mediaType') === 'movie'
              ? [
                  { id: 18, name: 'Drama' },
                  { id: 28, name: 'Action' },
                ]
              : [{ id: 18, name: 'Drama' }],
        }),
      ),
      http.get('/api/catalog/:resource', ({ request, params }) => {
        const url = new URL(request.url)
        asked.push(url)
        const prefix = params.resource === 'movies' ? 'Film' : 'Series'
        if (url.searchParams.get('genreId') === '18') {
          return HttpResponse.json(page([media(params.resource === 'movies' ? 10 : 20, `${prefix} drama`)]))
        }
        return HttpResponse.json(page([media(params.resource === 'movies' ? 30 : 40, `${prefix} chart`)]))
      }),
    )
    const { router } = renderApp('/films/discover', { role: 'user' })

    for (const heading of ['Trending this week', 'Popular films', 'Popular series', 'Top rated anime']) {
      expect(await screen.findByRole('region', { name: heading })).toBeInTheDocument()
    }
    const trending = screen.getByRole('region', { name: 'Trending this week' })
    expect(within(trending).getByText('screen-trending pick')).toBeInTheDocument()
    expect(
      within(screen.getByRole('region', { name: 'Popular films' })).getByRole('link', { name: 'All' }),
    ).toHaveAttribute('href', '/films/discover?kind=movie&sort=popular')
    expect(screen.getByText('From TMDB')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Genre' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Drama' }))
    await waitFor(() => expect(router.state.location.search).toBe('?genre=18'))
    const grid = await screen.findByRole('region', { name: 'Discover' })
    await waitFor(() => expect(posterTitles(grid)).toEqual(['Film drama', 'Series drama']))
    expect(screen.queryByRole('region', { name: 'Trending this week' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Genre' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Action' }))
    await waitFor(() => expect(router.state.location.search).toBe('?genre=28'))
    await waitFor(() =>
      expect(asked.filter((url) => url.searchParams.get('genreId') === '28').map((url) => url.pathname)).toEqual([
        '/api/catalog/movies',
      ]),
    )

    fireEvent.click(screen.getByRole('link', { name: 'Clear filters' }))
    await waitFor(() => expect(router.state.location.search).toBe(''))
    expect(await screen.findByRole('region', { name: 'Trending this week' })).toBeInTheDocument()
  })

  it('shows the charts of one kind, and sends old catalogue addresses to Discover', async () => {
    server.use(
      http.get('/api/charts/:chart/entries', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/api/catalog/genres', () => HttpResponse.json({ items: [] })),
      http.get('/api/catalog/:resource', ({ request, params }) => {
        const url = new URL(request.url)
        const name = `${params.resource} ${url.searchParams.get('orderBy')} ${url.searchParams.get('genreId') ?? ''}`
        return HttpResponse.json(page([media(params.resource === 'movies' ? 1 : 2, name.trim())]))
      }),
    )
    const { router } = renderApp('/animations', { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/films/discover'))
    expect(router.state.location.search).toBe('?kind=anime')
    expect(await screen.findByRole('region', { name: 'Popular anime' })).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Top rated anime' })).toHaveTextContent('series rating desc 16'),
    )
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Animated films' })).toHaveTextContent('movies popularity desc 16'),
    )
    expect(screen.queryByRole('button', { name: 'Genre' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Films' }))
    await waitFor(() => expect(router.state.location.search).toBe('?kind=movie'))
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Top rated films' })).toHaveTextContent('movies rating desc'),
    )
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'New releases' })).toHaveTextContent('movies releaseDate desc'),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Series' }))
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Top rated series' })).toHaveTextContent('series rating desc'),
    )
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Newly aired' })).toHaveTextContent('series releaseDate desc'),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Newest' }))
    await waitFor(() => expect(router.state.location.search).toBe('?kind=tv&sort=newest'))
    const grid = await screen.findByRole('region', { name: 'Discover' })
    await waitFor(() => expect(posterTitles(grid)).toEqual(['series releaseDate desc']))
  })
})

describe('Films & Series → Saved', () => {
  it('splits want to watch and watched, and can keep what the library holds [spec: saved/want-and-watched-tabs]', async () => {
    const state = (id: number, savedAt: string, watchedAt: string | null = null): LibraryStateItem => ({
      mediaKey: `tmdb:movie:${id}`,
      id,
      kind: 'movie',
      savedAt,
      watchedAt,
      updatedAt: savedAt,
    })
    const wanted = [state(2, '2026-11-20T00:00:00Z'), state(1, '2026-11-01T00:00:00Z')]
    const watched = [
      state(3, '2026-10-01T00:00:00Z', '2026-11-02T00:00:00Z'),
      { ...state(5, '2026-10-05T00:00:00Z', '2026-11-01T00:00:00Z'), savedAt: null },
    ]
    const queries: URLSearchParams[] = []
    server.use(
      http.get('/api/library-states', () =>
        HttpResponse.json(
          paged({
            items: [
              ...wanted,
              ...watched,
              { ...state(4, '2026-10-01T00:00:00Z'), kind: 'book', mediaKey: 'openlibrary:work:OL1W' },
            ],
          }),
        ),
      ),
      http.get('/api/library-items', ({ request }) => {
        const query = new URL(request.url).searchParams
        queries.push(query)
        const marks = query.get('status') === 'watched' ? watched : wanted
        const filtered = query.get('onlyInLibrary') === 'true' ? marks.filter(({ id }) => id === 1) : marks
        const ordered = query.get('orderBy') === 'savedAt asc' ? [...filtered].reverse() : filtered
        const cards = ordered.map((item) => ({
          ...item,
          ...media(Number(item.id), `Film ${item.id}`),
          libraryItemId: String(item.id),
        }))
        return HttpResponse.json(page(cards))
      }),
    )
    const { router } = renderApp('/films/saved', { role: 'user' })

    expect(await screen.findByRole('button', { name: 'Want to watch 2' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Watched 2' })).toBeInTheDocument()
    const wantedGrid = await screen.findByRole('region', { name: 'Want to watch' })
    await waitFor(() => expect(posterTitles(wantedGrid)).toEqual(['Film 2', 'Film 1']))
    expect(queries).toHaveLength(1)
    expect(queries[0].get('status')).toBe('saved')

    fireEvent.click(screen.getByRole('button', { name: 'Only in my library' }))
    await waitFor(() => expect(router.state.location.search).toBe('?in=1'))
    await waitFor(() => expect(posterTitles(screen.getByRole('region', { name: 'Want to watch' }))).toEqual(['Film 1']))
    fireEvent.click(screen.getByRole('button', { name: 'Only in my library' }))

    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'First saved' }))
    await waitFor(() =>
      expect(posterTitles(screen.getByRole('region', { name: 'Want to watch' }))).toEqual(['Film 1', 'Film 2']),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Watched 2' }))
    await waitFor(() => expect(router.state.location.search).toContain('m=seen'))
    const watchedGrid = await screen.findByRole('region', { name: 'Watched' })
    await waitFor(() => expect(posterTitles(watchedGrid)).toEqual(['Film 3', 'Film 5']))
    expect(queries.at(-1)?.get('status')).toBe('watched')
  })

  it('lists the followed series under Saved › Following with their new seasons, and changes or stops a follow [spec: follows/saved]', async () => {
    const follow = (id: number, title: string, extra: Partial<Subscription>): Subscription => ({
      id: `s-${id}`,
      subject: 'series',
      subjectKey: `tmdb:tv:${id}`,
      mode: 'notify',
      scope: null,
      bookFormats: null,
      title,
      subtitle: null,
      imageUrl: null,
      newCount: 0,
      createdAt: '2026-12-04T00:00:00Z',
      ...extra,
    })
    let follows = [follow(95396, 'Severance', { newCount: 1 }), follow(1399, 'Game of Thrones', { mode: 'auto' })]
    const writes: unknown[] = []
    server.use(
      http.get('/api/subscriptions', ({ request }) => {
        expect(new URL(request.url).searchParams.get('subject')).toBe('series')
        return HttpResponse.json(pageOf(follows))
      }),
      http.patch('/api/subscriptions/:key', async ({ request, params }) => {
        const key = decodeURIComponent(String(params.key))
        const body = (await request.json()) as Partial<Subscription>
        writes.push({ change: key, ...body })
        follows = follows.map((item) => (item.subjectKey === key ? { ...item, ...body } : item))
        return HttpResponse.json(follows.find((item) => item.subjectKey === key))
      }),
      http.delete('/api/subscriptions/:key', ({ params }) => {
        const key = decodeURIComponent(String(params.key))
        writes.push({ unfollow: key })
        follows = follows.filter((item) => item.subjectKey !== key)
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { router } = renderApp('/films/saved', { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: /^Following/ }))
    await waitFor(() => expect(router.state.location.search).toBe('?m=following'))
    const list = await screen.findByRole('region', { name: 'Following' })
    const severance = within(list).getByRole('article', { name: 'Severance' })
    expect(within(severance).getByRole('link', { name: 'Severance' })).toHaveAttribute('href', '/series/95396')
    expect(within(severance).getByText('1 new work')).toBeInTheDocument()
    const thrones = within(list).getByRole('article', { name: 'Game of Thrones' })
    expect(within(thrones).getByText('Requests new seasons')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Following 2' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(within(thrones).getByRole('button', { name: 'Following' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Tell me of new seasons' }))
    await waitFor(() => expect(within(thrones).getByText('Nothing new')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop following' }))
    await waitFor(() => expect(within(list).queryByRole('article', { name: 'Game of Thrones' })).toBeNull())
    expect(writes).toEqual([{ change: 'tmdb:tv:1399', mode: 'notify' }, { unfollow: 'tmdb:tv:1399' }])
  })

  it('says what to do when nothing is saved', async () => {
    server.use(http.get('/api/library-items', () => HttpResponse.json(page([]))))
    renderApp('/library/media', { role: 'user' })
    expect(await screen.findByText(/Nothing to watch yet/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Watched 0' }))
    expect(await screen.findByText('Nothing marked as watched yet.')).toBeInTheDocument()
  })
})
