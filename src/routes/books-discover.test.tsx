import type { LibraryBook } from '@shared/types/library'
import type { BookSearchItem } from '@shared/types/metadata'
import { BOOK_DISCOVER_SUBJECTS } from '@shared/types/views'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/app/i18n'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { renderApp } from '@/test/render-app'

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.removeItem('language')
})

function item(mediaKey: string, title: string, extra: Partial<BookSearchItem> = {}): BookSearchItem {
  return {
    mediaKey,
    title,
    authors: ['Someone'],
    languages: [],
    firstPublishYear: 2001,
    coverUrl: null,
    isbnCandidates: [],
    editionKeys: [],
    aliases: [],
    ...extra,
  }
}

const held: LibraryBook = {
  mediaKey: 'airmeta:book:am-2567698',
  title: '三体',
  authors: ['刘慈欣'],
  firstPublishYear: 2008,
  coverUrl: null,
  subjects: [],
  formats: ['ebook'],
  progress: [
    {
      format: 'ebook',
      fileId: '11111111-1111-4111-8111-111111111111',
      location: 'epubcfi(/6/14!/4/2:0)',
      fraction: 0.5,
      chapter: null,
      updatedAt: '2026-12-02T00:00:00.000Z',
    },
  ],
  addedAt: '2026-12-01T00:00:00.000Z',
}

const page = (items: BookSearchItem[], pageSize: number) => ({
  items: items.map((entry, index) => ({ rank: index + 1, item: { ...entry, links: {} } })),
  pagination: { page: 1, pageSize, totalItems: items.length, totalPages: 1 },
})

function serveLists(library: LibraryBook[] = [held]) {
  const asked: URL[] = []
  const trending = [
    item('airmeta:book:ol-OL1W', 'Dune', { languages: ['eng', 'fre'] }),
    item('airmeta:book:ol-OL2W', 'Les Misérables', { languages: ['fre'] }),
  ]
  const top250 = [
    item('airmeta:book:am-2567698', '三体', { authors: ['刘慈欣'], languages: ['chi'], held: true }),
    item('airmeta:book:am-2567699', '三体', { authors: ['刘慈欣'], languages: ['chi'], held: false }),
    item('airmeta:book:am-1003479', '中国历代政治得失', { authors: ['钱穆'], languages: ['chi'], held: false }),
  ]
  const recent = [item('airmeta:book:am-38176014', '咚咚吊桥，坠落', { languages: ['chi'], held: false })]
  server.use(
    http.get('/api/catalog/books/discover', () =>
      HttpResponse.json({
        shelves: {
          trending,
          'douban-top250': top250,
          'douban-new': recent,
          ...Object.fromEntries(
            BOOK_DISCOVER_SUBJECTS.map((subject) => [
              `subject-${subject}`,
              [item(`airmeta:book:ol-OL9${subject.length}W`, `${subject} book`)],
            ]),
          ),
        },
        library,
      }),
    ),
    http.get('/api/book-library/books', () => HttpResponse.json(paged({ items: library }))),
    http.get('/api/charts/:chart/entries', ({ params, request }) => {
      const url = new URL(request.url)
      asked.push(url)
      const size = Number(url.searchParams.get('pageSize'))
      const entries =
        params.chart === 'books-trending' ? trending : params.chart === 'books-douban-top250' ? top250 : recent
      return HttpResponse.json(page(entries, size))
    }),
    http.get('/api/catalog/books', ({ request }) => {
      const url = new URL(request.url)
      asked.push(url)
      const subject = url.searchParams.get('subject')
      return HttpResponse.json({
        items: [{ ...item(`airmeta:book:ol-OL9${subject?.length}W`, `${subject} book`), links: {} }],
        pagination: { page: 1, pageSize: 24, totalItems: 1, totalPages: 1 },
      })
    }),
  )
  return asked
}

function railTitles(): string[] {
  return screen.getAllByRole('region').map((region) => region.getAttribute('aria-label') ?? '')
}

async function interfaceLanguage(language: 'en-US' | 'zh-CN') {
  server.use(http.put('/api/account/interface-language', () => new HttpResponse(null, { status: 204 })))
  window.localStorage.setItem('language', language)
  await i18n.changeLanguage(language)
}

describe('Books → Discover', () => {
  it('shows its lists, not a results view of its own, when its address carries a search [spec: search/palette-only]', async () => {
    await interfaceLanguage('en-US')
    serveLists()
    renderApp('/books/discover?q=dune', { role: 'user' })

    expect(await screen.findByRole('region', { name: 'Trending on Open Library' })).toBeInTheDocument()
    expect(screen.queryByText('Results for “dune”')).toBeNull()
  })

  it("shows Open Library's trending books first, what the member is reading and each subject as rails, without Douban's lists in English [spec: books/discovery/discover-rails-and-grid]", async () => {
    await interfaceLanguage('en-US')
    serveLists()
    renderApp('/books/discover', { role: 'user' })

    expect(await screen.findByRole('region', { name: 'Science fiction' })).toBeInTheDocument()
    await screen.findByRole('region', { name: 'Reading now' })
    expect(railTitles().slice(0, 5)).toEqual([
      'Trending on Open Library',
      'Reading now',
      'Browse by subject',
      'Fiction',
      'Science fiction',
    ])
    expect(screen.queryByRole('region', { name: 'Douban Book Top 250' })).toBeNull()
    const trending = screen.getByRole('region', { name: 'Trending on Open Library' })
    await waitFor(() =>
      expect(within(trending).getByRole('link', { name: /Dune/ })).toHaveAttribute('href', '/books/ol-OL1W'),
    )
    expect(within(trending).getByRole('link', { name: 'All' })).toHaveAttribute(
      'href',
      '/books/discover?chart=trending',
    )

    expect(
      within(screen.getByRole('region', { name: 'Reading now' })).getByRole('link', { name: 'All' }),
    ).toHaveAttribute('href', '/books?state=reading&sort=recent')
  })

  it("shows Douban's lists first to a reader in Chinese [spec: books/discovery/discover-rails-and-grid]", async () => {
    await interfaceLanguage('zh-CN')
    const t = i18n.getFixedT('zh-CN')
    serveLists()
    renderApp('/books/discover', { role: 'user' })

    await screen.findByRole('region', { name: t('bookChart.trending') })
    await screen.findByRole('region', { name: t('bookChart.douban-new') })
    await screen.findByRole('region', { name: t('bookReadingNow') })
    expect(railTitles().slice(0, 4)).toEqual([
      t('bookChart.douban-new'),
      t('bookReadingNow'),
      t('bookChart.douban-top250'),
      t('bookChart.trending'),
    ])
    const top = screen.getByRole('region', { name: t('bookChart.douban-top250') })
    await waitFor(() =>
      expect(within(top).getByRole('link', { name: /中国历代政治得失/ })).toHaveAttribute('href', '/books/am-1003479'),
    )
    const [owned, unowned] = within(top).getAllByRole('link', { name: /三体/ })
    expect(owned).toHaveAttribute('href', '/books/am-2567698')
    expect(unowned).toHaveAttribute('href', '/books/am-2567699')
    expect(within(owned).getByText(/50%/)).toBeInTheDocument()
    expect(within(unowned).queryByText(/50%/)).toBeNull()
  })

  it('offers no Douban list among the charts to a reader not reading Chinese [spec: books/discovery/discover-rails-and-grid]', async () => {
    await interfaceLanguage('en-US')
    serveLists()
    renderApp('/books/discover', { role: 'user' })

    await screen.findByRole('region', { name: 'Trending on Open Library' })
    fireEvent.click(screen.getByRole('button', { name: 'Chart' }))
    expect(await screen.findByRole('menuitemradio', { name: 'Trending on Open Library' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitemradio', { name: 'Douban Book Top 250' })).toBeNull()
    expect(screen.queryByRole('menuitemradio', { name: 'New on Douban Book' })).toBeNull()
  })

  it("shows Douban's Top 250 as a chart to a reader reading Chinese [spec: books/discovery/discover-rails-and-grid]", async () => {
    await interfaceLanguage('zh-CN')
    const t = i18n.getFixedT('zh-CN')
    serveLists([])
    const { router } = renderApp('/books/discover', { role: 'user' })
    await screen.findByRole('region', { name: t('bookChart.trending') })

    fireEvent.click(screen.getByRole('button', { name: t('bookChartFilter') }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: t('bookChart.douban-top250') }))
    await waitFor(() => expect(router.state.location.search).toBe('?chart=douban-top250'))
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /中国历代政治得失/ })).toHaveAttribute('href', '/books/am-1003479'),
    )
    expect(screen.getByText(t('musicFromSource', { source: t('bookSourceDouban') }))).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /三体.*在库/ })).toHaveAttribute('href', '/books/am-2567698')
  })

  it('turns into one grid once a chart, subject or language is chosen, kept in the address [spec: books/discovery/discover-rails-and-grid]', async () => {
    await interfaceLanguage('en-US')
    const asked = serveLists()
    const { router } = renderApp('/books/discover', { role: 'user' })
    await screen.findByRole('region', { name: 'Trending on Open Library' })

    fireEvent.click(screen.getByRole('button', { name: 'Subject' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'History' }))
    await waitFor(() => expect(router.state.location.search).toBe('?subject=history'))
    const grid = await screen.findByRole('region', { name: 'Discover' })
    await waitFor(() => expect(within(grid).getByRole('link', { name: /history book/ })).toBeInTheDocument())
    expect(screen.queryByRole('region', { name: 'Trending on Open Library' })).toBeNull()
    expect(asked.some((url) => url.searchParams.get('subject') === 'history')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Chart' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Trending on Open Library' }))
    await waitFor(() => expect(router.state.location.search).toBe('?chart=trending'))
    fireEvent.click(screen.getByRole('button', { name: 'Language' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'French' }))
    fireEvent.click(screen.getByRole('button', { name: 'Period' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'This month' }))
    await waitFor(() => expect(router.state.location.search).toBe('?chart=trending&lang=fre&period=monthly'))
    await waitFor(() => expect(asked.some((url) => url.searchParams.get('period') === 'month')).toBe(true))
    const french = screen.getByRole('region', { name: 'Discover' })
    await waitFor(() => expect(within(french).getByRole('link', { name: /Les Misérables/ })).toBeInTheDocument())
    expect(within(french).getByRole('link', { name: /Dune/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'Clear filters' }))
    await waitFor(() => expect(router.state.location.search).toBe(''))
    expect(await screen.findByRole('region', { name: 'Browse by subject' })).toBeInTheDocument()
  })
})
