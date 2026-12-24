import type { MediaSearchItem } from '@shared/types/metadata'
import type { CollectionDetails, Collections } from '@shared/types/shelf'
import type { TitleAvailability } from '@shared/types/views'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { withPage } from '@/test/pages'
import { noAvailability, renderApp } from '@/test/render-app'

function media(id: number, title: string, releaseYear: string): MediaSearchItem {
  return {
    id,
    kind: 'movie',
    title,
    originalTitle: title,
    overview: `${title} overview`,
    posterUrl: `https://image.tmdb.org/t/p/w342/${id}.jpg`,
    backdropUrl: null,
    releaseYear,
    rating: 8.1,
    genres: [],
  }
}

const COLLECTIONS: Collections = {
  items: [
    {
      id: 'smart-top-rated',
      name: '高分精选 (≥ 8)',
      source: 'smart',
      tmdbCollectionId: null,
      itemCount: 8,
      posterUrl: null,
      posters: ['https://image.tmdb.org/t/p/w185/a.jpg', 'https://image.tmdb.org/t/p/w185/b.jpg'],
    },
    {
      id: 'boxset-dune',
      name: 'Dune',
      source: 'tmdb',
      tmdbCollectionId: 726871,
      itemCount: 1,
      posterUrl: 'https://image.tmdb.org/t/p/w342/dune.jpg',
      posters: [],
    },
    {
      id: 'made-in-infuse',
      name: 'Rainy days',
      source: 'manual',
      tmdbCollectionId: null,
      itemCount: 3,
      posterUrl: null,
      posters: [],
    },
  ],
}

const DUNE_SERIES: CollectionDetails = {
  id: 'boxset-dune',
  name: 'Dune',
  source: 'tmdb',
  tmdbCollectionId: 726871,
  overview: 'Paul Atreides unites with the Fremen.',
  posterUrl: null,
  backdropUrl: 'https://image.tmdb.org/t/p/original/dune-bd.jpg',
  parts: [
    { media: media(438631, 'Dune', '2021'), releaseDate: '2021-09-15', state: 'library' },
    { media: media(693134, 'Dune: Part Two', '2024'), releaseDate: '2024-02-27', state: 'missing' },
    { media: media(1170608, 'Dune: Part Three', '2026'), releaseDate: '2026-12-18', state: 'unreleased' },
  ],
}

function serveLibrary() {
  server.use(
    http.get('/api/collections', () => HttpResponse.json(withPage(COLLECTIONS))),
    http.get('/api/library-titles', () => HttpResponse.json(paged({ items: [], genres: [] }))),
  )
}

describe('collections', () => {
  it('lists smart collections and film series in the library’s Collections view [spec: collections/library-view]', async () => {
    serveLibrary()
    const { router } = renderApp('/films', { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Collections' }))
    await waitFor(() => expect(router.state.location.search).toBe('?kind=collections'))
    expect(await screen.findByText('3 collections')).toBeInTheDocument()

    const grid = screen.getByRole('region', { name: 'Collections' })
    const cards = within(grid).getAllByRole('link')
    expect(cards.map((card) => card.getAttribute('href'))).toEqual([
      '/collections/smart-top-rated',
      '/collections/tmdb/726871',
      '/collections/made-in-infuse',
    ])
    expect(cards[0]).toHaveTextContent('SmartTop rated8 titles · automatic')
    expect(cards[0]?.querySelectorAll('img')).toHaveLength(2)
    expect(cards[1]).toHaveTextContent('SeriesDune1 in the library')
    expect(cards[2]).toHaveTextContent('CollectionRainy days3 in the library')
  })

  it('lists a series’ parts in order and gets the missing ones [spec: collections/get-missing]', async () => {
    const requested: string[] = []
    const availability = new Map<string, TitleAvailability>()
    server.use(
      http.get('/api/tmdb-collections/726871', () => HttpResponse.json(DUNE_SERIES)),
      http.get('/api/availability', ({ request }) => {
        const keys = new URL(request.url).searchParams.get('mediaKeys')?.split(',') ?? []
        return HttpResponse.json({ items: keys.map((key) => availability.get(key) ?? noAvailability(key)) })
      }),
      http.get('/api/requests', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
      ),
      http.post('/api/requests', async ({ request }) => {
        const { mediaKey } = (await request.json()) as { mediaKey: string }
        requested.push(mediaKey)
        availability.set(mediaKey, {
          ...noAvailability(mediaKey),
          state: 'requested',
          requests: [{ id: 'r', status: 'pending', seasonNumber: null, rejectionReason: null }],
        })
        return HttpResponse.json({ id: 'r', mediaKey }, { status: 201 })
      }),
    )
    renderApp('/collections/tmdb/726871', { role: 'user' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Dune' })).toBeInTheDocument()
    expect(screen.getByText('Series · 3 films')).toBeInTheDocument()
    expect(screen.getByText('1 in the library')).toBeInTheDocument()
    expect(screen.getByText('2021–2026')).toBeInTheDocument()
    const stage = screen.getByRole('region', { name: 'Dune' })
    expect(within(stage).getByRole('link', { name: 'Play' })).toHaveAttribute('href', '/movies/438631')

    const rows = within(screen.getByRole('region', { name: 'Parts' })).getAllByRole('listitem')
    expect(rows.map((row) => row.querySelector('h3')?.textContent)).toEqual([
      'Dune2021',
      'Dune: Part Two2024',
      'Dune: Part Three2026',
    ])
    expect(within(rows[0] as HTMLElement).getByRole('link', { name: 'Play' })).toBeInTheDocument()
    expect(within(rows[1] as HTMLElement).getByRole('button', { name: 'Request' })).toBeInTheDocument()
    expect(within(rows[2] as HTMLElement).getByText('Out in 2026')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Get the missing 1' }))
    await waitFor(() => expect(requested).toEqual(['tmdb:movie:693134']))
    expect(await screen.findByText('Requested 1')).toBeInTheDocument()
    expect(await within(rows[1] as HTMLElement).findByText('Waiting for approval')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Get the missing/ })).toBeNull()

    fireEvent.click(within(rows[2] as HTMLElement).getByRole('button', { name: 'Request' }))
    await waitFor(() => expect(requested).toEqual(['tmdb:movie:693134', 'tmdb:movie:1170608']))
    expect(
      await within(rows[2] as HTMLElement).findByText('Out in 2026 · got automatically once out'),
    ).toBeInTheDocument()
  })

  it('opens a smart collection by its id and says when a collection is gone', async () => {
    server.use(
      http.get('/api/collections/smart-top-rated', () =>
        HttpResponse.json({
          ...DUNE_SERIES,
          id: 'smart-top-rated',
          name: '高分精选 (≥ 8)',
          source: 'smart',
          tmdbCollectionId: null,
          parts: [{ media: media(496243, 'Parasite', '2019'), releaseDate: null, state: 'library' }],
        } satisfies CollectionDetails),
      ),
      http.get('/api/collections/gone', () => HttpResponse.json({ title: 'Collection not found.' }, { status: 404 })),
    )
    const first = renderApp('/collections/smart-top-rated', { role: 'user' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Top rated' })).toBeInTheDocument()
    expect(screen.getByText('Collection · 1 titles')).toBeInTheDocument()
    first.unmount()

    renderApp('/collections/gone', { role: 'user' })
    expect(await screen.findByText('This collection was not found.')).toBeInTheDocument()
  })
})
