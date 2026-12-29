import type { RecentLibraryTitle, RecentLibraryTitles } from '@shared/types/library'
import type { BookSearchItem, MediaSearchItem, MusicChartItem } from '@shared/types/metadata'
import type { RequestSummary } from '@shared/types/requests'
import type { CollectionDetails, ContinueWatching, ContinueWatchingItem } from '@shared/types/shelf'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { recentlyAddedLine } from '@/shared/lib/home'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

function media(id: number, title: string, kind: 'movie' | 'tv' = 'movie', rating = 7.5): MediaSearchItem {
  return {
    id,
    kind,
    title,
    originalTitle: title,
    overview: '',
    posterUrl: `https://image.tmdb.org/t/p/w342/${id}.jpg`,
    backdropUrl: `https://image.tmdb.org/t/p/w780/${id}-backdrop.jpg`,
    releaseYear: '2024',
    rating,
    genres: [],
  }
}

const severanceEpisode: ContinueWatchingItem = {
  kind: 'episode',
  tmdbId: 95396,
  seasonNumber: 1,
  episodeNumber: 3,
  title: 'Severance',
  episodeTitle: 'In Perpetuity',
  backdropUrl: 'https://image.tmdb.org/t/p/w1280/sev.jpg',
  stillUrl: null,
  positionSeconds: 30 * 60,
  durationSeconds: 53 * 60,
  lastPlayedAt: '2026-12-02T08:00:00.000Z',
}

const duneFilm: ContinueWatchingItem = {
  kind: 'movie',
  tmdbId: 693134,
  seasonNumber: null,
  episodeNumber: null,
  title: 'Dune: Part Two',
  episodeTitle: null,
  backdropUrl: null,
  stillUrl: null,
  positionSeconds: 3600,
  durationSeconds: 3600 + 78 * 60,
  lastPlayedAt: '2026-12-01T20:00:00.000Z',
}

function recent(item: MediaSearchItem, addedAt: string, newEpisodes: RecentLibraryTitle['newEpisodes'] = null) {
  return {
    mediaKey: `tmdb:${item.kind}:${item.id}`,
    kind: item.kind,
    id: item.id,
    addedAt,
    anime: false,
    media: item,
    newEpisodes,
  } satisfies RecentLibraryTitle
}

const request: RequestSummary = {
  id: 'req-1',
  mediaKey: 'tmdb:movie:872585',
  kind: 'movie',
  seasonNumber: null,
  bookFormat: null,
  subscriptionId: null,
  title: 'Oppenheimer',
  year: '2023',
  imageUrl: null,
  status: 'approved',
  stage: 'downloading',
  rejectionReason: null,
  requester: { id: 'user-1', name: 'Test User' },
  download: {
    id: 'dl-1',
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 62,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: 100,
    downloadBps: 0,
    storageUploadBps: 0,
  },
  fulfilmentMessage: null,
  fulfilmentDetail: null,
  nextSearchAt: null,
  nextAirDate: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
}

const TMDB_TITLES: Record<number, string> = { 95396: 'Severance', 693134: 'Dune: Part Two' }

function serveHome(options: {
  continueWatching?: ContinueWatchingItem[]
  recent?: RecentLibraryTitle[]
  topRated?: MediaSearchItem[]
  trending?: MediaSearchItem[]
  albums?: MusicChartItem[]
  books?: BookSearchItem[]
  requests?: RequestSummary[]
}) {
  server.use(
    http.get('/api/continue-watching', () =>
      HttpResponse.json({ items: options.continueWatching ?? [] } satisfies ContinueWatching),
    ),
    http.get('/api/recent-library-titles', () =>
      HttpResponse.json({ items: options.recent ?? [] } satisfies RecentLibraryTitles),
    ),
    http.get('/api/collections/smart-top-rated', () =>
      options.topRated
        ? HttpResponse.json({
            id: 'smart-top-rated',
            name: '高分精选 (≥ 8)',
            source: 'smart',
            tmdbCollectionId: null,
            overview: null,
            posterUrl: null,
            backdropUrl: null,
            parts: options.topRated.map((item) => ({ media: item, releaseDate: null, state: 'library' })),
          } satisfies CollectionDetails)
        : HttpResponse.json({ title: 'Collection not found.' }, { status: 404 }),
    ),
    http.get('/api/charts/screen-trending/entries', () => chartEntries(options.trending ?? [], 20)),
    http.get('/api/charts/albums-top/entries', () => chartEntries(options.albums ?? [], 20)),
    http.get('/api/charts/books-trending/entries', ({ request }) => {
      expect(new URL(request.url).searchParams.get('period')).toBe('week')
      return chartEntries(options.books ?? [], 24)
    }),
    http.get('/api/requests', () => {
      const items = options.requests ?? []
      return HttpResponse.json({
        items,
        pagination: { page: 1, pageSize: 30, totalItems: items.length, totalPages: 1 },
      })
    }),
    http.get('/api/catalog/:resource/:id', ({ params }) =>
      HttpResponse.json({
        ...media(
          Number(params.id),
          TMDB_TITLES[Number(params.id)] ?? `TMDB ${params.id}`,
          params.resource === 'movies' ? 'movie' : 'tv',
        ),
        backdropUrl: null,
        logoUrl: null,
      }),
    ),
  )
}

function chartEntries<T>(entries: T[], pageSize: number) {
  return HttpResponse.json({
    items: entries.map((item, index) => ({ rank: index + 1, item })),
    pagination: { page: 1, pageSize, totalItems: entries.length, totalPages: 1 },
  })
}

describe('Home', () => {
  it('shows the album and book charts below trending films, with links to title pages and charts [spec: home/discovery-rows]', async () => {
    server.use(http.get('/api/favorite-songs', () => new HttpResponse(null, { status: 404 })))
    serveHome({
      trending: [media(693134, 'Dune: Part Two')],
      albums: [
        {
          mediaKey: 'deezer:album:127296',
          pageKey: 'deezer:album:127296',
          provider: 'deezer',
          resourceType: 'album',
          title: 'Discovery',
          artist: 'Daft Punk',
          albumTitle: null,
          releaseType: 'album',
          releaseDate: null,
          explicit: false,
          imageUrl: null,
          thumbnailUrl: null,
          standing: null,
        },
      ],
      books: [
        {
          mediaKey: 'airmeta:book:ol-OL232824W',
          title: 'The Hobbit',
          authors: ['J. R. R. Tolkien'],
          languages: ['eng'],
          firstPublishYear: 1937,
          coverUrl: null,
          isbnCandidates: [],
          editionKeys: [],
          aliases: [],
        },
      ],
    })
    renderApp('/', { role: 'user' })

    const films = await screen.findByRole('region', { name: 'Trending' })
    const albums = await screen.findByRole('region', { name: 'Popular albums' })
    const books = await screen.findByRole('region', { name: 'Trending books this week' })
    expect(films.nextElementSibling).toBe(albums)
    expect(albums.nextElementSibling).toBe(books)
    expect(within(albums).getByRole('link', { name: 'Discovery' })).toHaveAttribute(
      'href',
      '/music/albums/deezer-127296',
    )
    expect(within(books).getByRole('link', { name: /The Hobbit/ })).toHaveAttribute('href', '/books/ol-OL232824W')
    expect(within(albums).getByRole('link', { name: 'Discover' })).toHaveAttribute(
      'href',
      '/music/discover?kind=albums&chart=top',
    )
    expect(within(books).getByRole('link', { name: 'Discover' })).toHaveAttribute(
      'href',
      '/books/discover?chart=trending',
    )
  })

  it('puts the title played last on the stage, with the episode and the time left [spec: home/continue-stage]', async () => {
    serveHome({ continueWatching: [severanceEpisode, duneFilm] })
    renderApp('/', { role: 'user' })

    const stage = await screen.findByRole('region', { name: 'Severance' })
    expect(within(stage).getByRole('heading', { level: 1 })).toHaveTextContent('Severance')
    expect(within(stage).getByText('Season 1 · Episode 3')).toBeInTheDocument()
    expect(within(stage).getByText('In Perpetuity')).toBeInTheDocument()
    expect(within(stage).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '57')
    expect(within(stage).getByRole('link', { name: 'Resume · 23 min left' })).toHaveAttribute(
      'href',
      '/watch/tv/95396/1/3',
    )
    expect(within(stage).getByRole('link', { name: 'Details' })).toHaveAttribute('href', '/series/95396')
  })

  it('opens the title from a Continue watching card, and resumes from its play button [spec: playback/resume]', async () => {
    serveHome({ continueWatching: [severanceEpisode, duneFilm] })
    const { router } = renderApp('/', { role: 'user' })

    const row = await screen.findByRole('region', { name: 'Continue watching' })
    const items = within(row).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'SeveranceS1 · E3 · 23 min left',
      'Dune: Part Two1 h 18 min left',
    ])
    expect(within(items[1] as HTMLElement).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '43')
    expect(within(items[0] as HTMLElement).getByRole('link', { name: 'Resume Severance' })).toHaveAttribute(
      'href',
      '/watch/tv/95396/1/3',
    )
    expect(within(items[0] as HTMLElement).getByRole('link', { name: /S1 · E3/ })).toHaveAttribute(
      'href',
      '/series/95396',
    )

    fireEvent.click(within(items[1] as HTMLElement).getByRole('link', { name: 'Resume Dune: Part Two' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/watch/movie/693134'))
  })

  it('says when a title arrived and which episodes a series gained [spec: home/recently-added]', async () => {
    const now = new Date()
    serveHome({
      recent: [
        recent(media(792307, 'Poor Things'), now.toISOString()),
        recent(media(126308, 'Shōgun', 'tv'), now.toISOString(), { seasonNumber: 2, episodeCount: 3 }),
      ],
    })
    renderApp('/', { role: 'user' })

    const row = await screen.findByRole('list', { name: 'Recently added' })
    const posters = within(row).getAllByRole('listitem')
    expect(posters.map((poster) => poster.querySelector('b')?.textContent)).toEqual(['Poor Things', 'Shōgun'])
    expect(within(posters[0] as HTMLElement).getByText('Today')).toBeInTheDocument()
    expect(within(posters[1] as HTMLElement).getByText('Season 2 · 3 new episodes')).toBeInTheDocument()
    const stage = screen.getByRole('region', { name: 'Poor Things' })
    expect(within(stage).getByRole('link', { name: 'Play' })).toHaveAttribute('href', '/watch/movie/792307')
  })

  it('shows requests on the way, the Top rated collection and trending from TMDB [spec: home/top-rated-collection]', async () => {
    serveHome({
      continueWatching: [duneFilm],
      requests: [request],
      topRated: [media(496243, 'Parasite', 'movie', 8.5), media(129, 'Spirited Away', 'movie', 8.5)],
      trending: [media(76331, 'Succession', 'tv')],
    })
    renderApp('/', { role: 'user' })

    const requests = await screen.findByRole('region', { name: 'My requests' })
    expect(within(requests).getByText('1 on the way')).toBeInTheDocument()
    expect(within(requests).getByRole('link', { name: 'All requests' })).toHaveAttribute('href', '/requests')
    expect(within(requests).getByText('Arriving · 62%')).toBeInTheDocument()
    expect(within(requests).getByRole('link', { name: 'Play now' })).toHaveAttribute('href', '/watch/movie/872585')

    const topRated = await screen.findByRole('region', { name: 'Top rated' })
    expect(within(topRated).getByText('Rated 8 or higher in the library')).toBeInTheDocument()
    expect([...topRated.querySelectorAll('b')].map((title) => title.textContent)).toEqual(['Parasite', 'Spirited Away'])
    expect(within(topRated).getByRole('link', { name: 'All collections' })).toHaveAttribute(
      'href',
      '/films?kind=collections',
    )

    const trending = await screen.findByRole('region', { name: 'Trending' })
    expect(within(trending).getByText('Succession')).toBeInTheDocument()
    expect(within(trending).getByRole('link', { name: 'Discover' })).toHaveAttribute('href', '/films/discover')
  })

  it('says how to start when the library is empty', async () => {
    serveHome({})
    renderApp('/', { role: 'user' })
    expect(
      await screen.findByText('Nothing in the library yet. Pick a few titles to watch from Discover.'),
    ).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Continue watching' })).not.toBeInTheDocument()
  })
})

describe('Home in the reader’s language', () => {
  it('names the stage title and episode in the display language, with its logo [spec: home/hero-logo-language]', async () => {
    serveHome({ continueWatching: [severanceEpisode] })
    const asked: string[] = []
    const catalogReads: string[] = []
    server.use(
      http.get('/api/continue-watching', ({ request }) => {
        asked.push(new URL(request.url).searchParams.get('language') ?? '')
        return HttpResponse.json({
          items: [
            {
              ...severanceEpisode,
              title: '人生切割术',
              episodeTitle: '永恒',
              logoUrl: 'https://image.tmdb.org/t/p/w500/severance-zh.png',
            },
          ],
        } satisfies ContinueWatching)
      }),
      http.get('/api/catalog/series/*', ({ request }) => {
        catalogReads.push(new URL(request.url).pathname)
        return HttpResponse.json(null, { status: 500 })
      }),
    )
    renderApp('/', {
      session: {
        user: {
          id: 'user-1',
          name: 'Test User',
          email: null,
          image: null,
          role: 'user',
          mustChangePassword: false,
          interfaceLanguage: 'zh-CN',
        },
        passwordReset: 'administrator',
      },
    })

    const logo = await screen.findByRole('img', { name: '人生切割术' })
    expect(logo).toHaveAttribute('src', 'https://image.tmdb.org/t/p/w500/severance-zh.png')
    const stage = screen.getByRole('region', { name: '人生切割术' })
    expect(await within(stage).findByText('永恒')).toBeInTheDocument()
    expect(asked).toEqual(['zh-CN'])
    expect(catalogReads).toEqual([])
  })

  it('builds the stage, Continue watching and Recently added from their lists, reading no title details', async () => {
    const poorThings = media(792307, 'Poor Things')
    serveHome({ continueWatching: [duneFilm], recent: [recent(poorThings, new Date().toISOString())] })
    const reads: string[] = []
    server.use(
      http.get('/api/continue-watching', () => {
        reads.push('continue-watching')
        return HttpResponse.json({ items: [duneFilm] } satisfies ContinueWatching)
      }),
      http.get('/api/recent-library-titles', () => {
        reads.push('recent-titles')
        return HttpResponse.json({
          items: [recent(poorThings, new Date().toISOString())],
        } satisfies RecentLibraryTitles)
      }),
      http.get('/api/catalog/:resource/:id', ({ request }) => {
        reads.push(new URL(request.url).pathname)
        return HttpResponse.json(null, { status: 500 })
      }),
    )
    renderApp('/', { role: 'user' })

    expect(await screen.findByRole('region', { name: 'Dune: Part Two' })).toBeInTheDocument()
    const row = await screen.findByRole('region', { name: 'Continue watching' })
    expect(within(row).getByText('Dune: Part Two')).toBeInTheDocument()
    expect(await screen.findByText('Poor Things')).toBeInTheDocument()
    expect(reads.sort()).toEqual(['continue-watching', 'recent-titles'])
  })
})

describe('Recently added line', () => {
  const t = (key: string, options?: Record<string, unknown>) => `${key}${options ? JSON.stringify(options) : ''}`
  const now = new Date(2026, 11, 2, 9)
  const at = (daysAgo: number) => ({ addedAt: new Date(2026, 11, 2 - daysAgo, 23).toISOString(), newEpisodes: null })

  it('reads days the way people say them', () => {
    expect(recentlyAddedLine(at(0), t, now)).toBe('homeAddedToday')
    expect(recentlyAddedLine(at(1), t, now)).toBe('homeAddedYesterday')
    expect(recentlyAddedLine(at(3), t, now)).toBe('homeAddedDaysAgo{"count":3}')
    expect(recentlyAddedLine(at(9), t, now)).toBe('homeAddedLastWeek')
    expect(recentlyAddedLine(at(30), t, now)).toBe('homeAddedOn{"month":11,"day":2}')
  })
})
