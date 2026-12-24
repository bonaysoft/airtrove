import { SEARCH_GROUPS, SEARCH_STREAM_TYPE } from '@shared/global-search'
import { buildTmdbMediaKey } from '@shared/media-key'
import type { MediaSearchItem } from '@shared/types/metadata'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import { globalSearchHandler } from '@/test/global-search'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const TRIGGER = /Search movies, series, music, books/

beforeEach(() => {
  window.localStorage.clear()
  server.use(
    http.get('/api/downloads', ({ request }) => {
      const pageSize = Number(new URL(request.url).searchParams.get('pageSize') ?? 20)
      return HttpResponse.json({ items: [], pagination: { page: 1, pageSize, totalItems: 0, totalPages: 0 } })
    }),
    http.get('/api/library/items', () =>
      HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 24, totalItems: 0, totalPages: 0 } }),
    ),
  )
})

describe('global search palette', () => {
  it('opens from the top-bar button, Cmd/Ctrl+K and slash on first-level pages, and Escape closes it [spec: search/open-palette]', async () => {
    for (const [path, heading] of [
      ['/downloads', 'Downloads'],
      ['/books/saved', 'Books'],
    ] as const) {
      const view = renderApp(path)
      await screen.findByRole('heading', { level: 1, name: heading })

      fireEvent.click(visibleTrigger())
      expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument()
      fireEvent.keyDown(searchInput(), { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull())

      for (const shortcut of [{ key: 'k', metaKey: true }, { key: 'k', ctrlKey: true }, { key: '/' }]) {
        fireEvent.keyDown(document.body, shortcut)
        expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument()
        fireEvent.keyDown(searchInput(), { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull())
      }
      view.unmount()
    }
  })

  it('groups results by kind with counts and narrows to one scope [spec: search/grouped-results]', async () => {
    serveCatalog({
      media: [1, 2, 3, 4, 5].map((id) => movie(id, `Dune ${id}`)),
      people: [person(137427, 'Denis Villeneuve')],
      music: [album('am-1', 'Dune Soundtrack'), album('am-2', 'Dune Remixes')],
      books: [book('OL1W', 'Dune')],
    })
    renderApp('/downloads')
    await openPalette()

    fireEvent.change(searchInput(), { target: { value: 'dune' } })
    const list = await screen.findByRole('listbox')
    await within(list).findByText('Dune Soundtrack')

    expect(groupTitles(list)).toEqual(['Film & TV', 'People', 'Music', 'Books'])
    expect(optionTitles(list)).toEqual([
      'Dune 1',
      'Dune 2',
      'Dune 3',
      'Dune 4',
      'Denis Villeneuve',
      'Dune Soundtrack',
      'Dune Remixes',
      'Dune',
    ])
    expect(scopeCounts()).toEqual({
      All: '9',
      'Film & TV': '5',
      People: '1',
      Music: '2',
      Artists: '0',
      Songs: '0',
      Books: '1',
    })

    fireEvent.click(screen.getByRole('button', { name: 'View all 5' }))
    await waitFor(() => expect(optionTitles(list)).toEqual(['Dune 1', 'Dune 2', 'Dune 3', 'Dune 4', 'Dune 5']))
    expect(screen.getByRole('button', { name: /^Film & TV/ })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.keyDown(searchInput(), { key: 'Tab' })
    expect(screen.getByRole('button', { name: /^People/ })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(optionTitles(list)).toEqual(['Denis Villeneuve']))
    fireEvent.keyDown(searchInput(), { key: 'Tab' })
    expect(screen.getByRole('button', { name: /^Music/ })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(optionTitles(list)).toEqual(['Dune Soundtrack', 'Dune Remixes']))

    fireEvent.click(screen.getByRole('button', { name: /^Books/ }))
    await waitFor(() => expect(optionTitles(list)).toEqual(['Dune']))
  })

  it('reuses streamed results and enriches a longer group on demand [spec: search/progressive-groups]', async () => {
    const requested: string[] = []
    let sendLine: (line: object) => void = () => undefined
    let endStream: () => void = () => undefined
    server.use(
      http.get('/api/search', ({ request }) => {
        const params = new URL(request.url).searchParams
        requested.push(new URL(request.url).search)
        if (params.get('scope') === 'media') {
          return new HttpResponse(
            `${JSON.stringify({ group: 'media', items: [{ ...movie(5, 'Dune 5'), held: true }], count: 1 })}\n`,
            { headers: { 'Content-Type': SEARCH_STREAM_TYPE } },
          )
        }
        if (params.get('scope') !== 'all') return new HttpResponse(null, { status: 500 })
        const encoder = new TextEncoder()
        const body = new ReadableStream({
          start(controller) {
            sendLine = (line) => {
              const data = encoder.encode(`${JSON.stringify(line)}\n`)
              const head = data.indexOf(0xe6)
              const split = head === -1 ? data.length - 3 : head + 1
              controller.enqueue(data.slice(0, split))
              controller.enqueue(data.slice(split))
            }
            endStream = () => controller.close()
            sendLine({
              group: 'media',
              items: ['Dune 沙丘', 'Dune 2', 'Dune 3', 'Dune 4', 'Dune 5'].map((title, i) => ({
                ...movie(i + 1, title),
                held: i < 4 ? false : undefined,
              })),
              count: 5,
            })
          },
        })
        return new HttpResponse(body, { headers: { 'Content-Type': SEARCH_STREAM_TYPE } })
      }),
    )
    renderApp('/downloads')
    await openPalette()
    fireEvent.change(searchInput(), { target: { value: 'du' } })
    fireEvent.change(searchInput(), { target: { value: 'dune' } })
    const list = screen.getByRole('listbox')
    expect(await within(list).findByText('Dune 沙丘')).toBeVisible()
    expect(within(list).getAllByText('Not in library')[0]).toBeVisible()
    expect(screen.getByRole('button', { name: /^People$/ })).toBeVisible()
    expect(within(list).queryByText('Denis Villeneuve')).toBeNull()

    expect(within(list).queryByText('Dune 5')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View all 5' }))
    expect(await within(list).findByText('Dune 5')).toBeVisible()
    expect(await within(list).findByText('In library')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^All/ }))
    expect(within(list).queryByText('Dune 5')).toBeNull()

    sendLine({ group: 'books', failed: true })
    await waitFor(() => expect(groupTitles(list)).toEqual(['Film & TV', 'Books']))
    expect(within(list).getByText('Dune 沙丘')).toBeVisible()
    const failed = within(list).getByText("Couldn't load")
    expect(failed.closest('[cmdk-group]')).toHaveTextContent('Books')

    sendLine({ group: 'people', items: [person(137427, 'Denis Villeneuve')], count: 1 })
    sendLine({
      group: 'music',
      items: [1, 2, 3, 4, 5].map((i) => album(`am-${i}`, `Dune album ${i}`)),
      count: 5,
      degraded: true,
    })
    for (const group of SEARCH_GROUPS.filter((group) => !['media', 'people', 'music', 'books'].includes(group))) {
      sendLine({ group, items: [], count: 0 })
    }
    endStream()
    expect(await within(list).findByText('Denis Villeneuve')).toBeVisible()
    expect(within(list).getAllByText("Couldn't load")).toHaveLength(1)
    for (const label of [/^People/, /^Music/, /^Artists/, /^Songs/, /^Books/, /^Film & TV/, /^All/]) {
      const tab = screen.getByRole('button', { name: label })
      fireEvent.click(tab)
      expect(tab).toHaveAttribute('aria-pressed', 'true')
      if (label.source === '^People') expect(within(list).getByText('Denis Villeneuve')).toBeVisible()
      if (label.source === '^Music') expect(within(list).getByText('Dune album 5')).toBeVisible()
      if (label.source === '^Books') expect(within(list).getByText("Couldn't load")).toBeVisible()
    }
    expect(requested).toEqual(['?q=dune&scope=all&language=en-US', '?q=dune&scope=media&language=en-US'])
  })

  it('opens the selected result and jumps to a page from the keyboard [spec: search/open-result]', async () => {
    serveCatalog({
      media: [movie(1, 'Dune'), movie(2, 'Dune: Part Two')],
      music: [],
      books: [book('OL1W', 'Downloads for Dummies')],
    })
    const { router } = renderApp('/downloads')
    await openPalette()

    fireEvent.change(searchInput(), { target: { value: 'dune' } })
    await screen.findByText('Dune: Part Two')
    await waitFor(() => expect(selectedOption()).toHaveTextContent('Dune'))
    fireEvent.keyDown(searchInput(), { key: 'ArrowDown' })
    expect(selectedOption()).toHaveTextContent('Dune: Part Two')
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/movies/2'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull())

    await act(() => router.navigate('/books/saved'))
    await openPalette()
    fireEvent.change(searchInput(), { target: { value: 'Downloads' } })
    await screen.findByText('Downloads for Dummies')
    expect(groupTitles(screen.getByRole('listbox'))[0]).toBe('Pages')
    await waitFor(() => expect(selectedOption()).toHaveTextContent('Downloads'))
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/downloaders'))
  })

  it('marks each film and series as in the library or not [spec: search/library-state]', async () => {
    serveCatalog({
      media: [movie(1, 'Dune'), movie(2, 'Dune: Part Two')],
      music: [],
      books: [],
      held: ['tmdb:movie:2'],
    })
    renderApp('/downloads')
    await openPalette()
    fireEvent.change(searchInput(), { target: { value: 'dune' } })
    const list = await screen.findByRole('listbox')
    await waitFor(() => expect(within(list).getAllByRole('option')[1]).toHaveTextContent('Dune: Part Two'))
    await waitFor(() => expect(within(list).getAllByRole('option')[1]).toHaveTextContent(/In library$/))
    expect(within(list).getAllByRole('option')[0]).toHaveTextContent(/Not in library$/)
  })

  it('opens a person from the keyboard [spec: search/open-person]', async () => {
    serveCatalog({ media: [], people: [person(137427, 'Denis Villeneuve')], music: [], books: [] })
    const { router } = renderApp('/downloads')
    await openPalette()
    fireEvent.change(searchInput(), { target: { value: 'villeneuve' } })
    const option = await screen.findByRole('option', { name: /Denis Villeneuve/ })
    expect(option).toHaveTextContent('Director · Dune / Arrival')
    await waitFor(() => expect(selectedOption()).toHaveTextContent('Denis Villeneuve'))
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/people/137427'))
  })

  it('lists recent searches before typing and searches again when one is chosen [spec: search/recent]', async () => {
    serveCatalog({ media: [movie(7, 'Arrival')], music: [], books: [] })
    const { router } = renderApp('/downloads')
    await openPalette()
    expect(screen.queryByText('Recent searches')).toBeNull()
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: /Downloads/ })).toBeInTheDocument()

    fireEvent.change(searchInput(), { target: { value: 'arrival' } })
    await screen.findByText('Arrival')
    await waitFor(() => expect(selectedOption()).toHaveTextContent('Arrival'))
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/movies/7'))

    await act(() => router.navigate('/downloads'))
    await openPalette()
    expect(searchInput()).toHaveValue('')
    expect(screen.getByText('Recent searches')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /arrival/ }))
    expect(searchInput()).toHaveValue('arrival')
    expect(await screen.findByRole('option', { name: /Arrival/ })).toBeInTheDocument()

    fireEvent.change(searchInput(), { target: { value: 'arr' } })
    expect(screen.queryByText('Recent searches')).toBeNull()
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    expect(router.state.location.pathname).toBe('/downloads')
  })
})

async function openPalette() {
  await screen.findByRole('heading', { level: 1 })
  fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
  await screen.findByRole('dialog', { name: 'Search' })
}

function visibleTrigger() {
  return screen.getAllByRole('button', { name: TRIGGER })[0]
}

function searchInput() {
  return within(screen.getByRole('dialog', { name: 'Search' })).getByRole('combobox')
}

function selectedOption() {
  return screen.getAllByRole('option').find((option) => option.getAttribute('aria-selected') === 'true')
}

function optionTitles(list: HTMLElement) {
  return within(list)
    .getAllByRole('option')
    .map((option) => option.querySelector('.font-semibold')?.textContent)
}

function groupTitles(list: HTMLElement) {
  return [...list.querySelectorAll('[data-slot="command-group"]')].map(
    (group) => group.querySelector('[cmdk-group-items] > div')?.firstChild?.textContent,
  )
}

function scopeCounts() {
  const scopes = screen.getByRole('group', { name: 'Search scope' })
  return Object.fromEntries(
    within(scopes)
      .getAllByRole('button')
      .map((button) => [button.firstChild?.textContent, button.lastChild?.textContent]),
  )
}

function serveCatalog(results: {
  media: MediaSearchItem[]
  people?: unknown[]
  music: unknown[]
  artists?: unknown[]
  songs?: unknown[]
  books: unknown[]
  held?: string[]
}) {
  server.use(
    globalSearchHandler({
      ...results,
      media: results.media.map((item) => ({
        ...item,
        held: results.held?.includes(buildTmdbMediaKey(item.kind, item.id)) ?? false,
      })),
    }),
    http.get('/api/catalog/movies/:id', () => HttpResponse.json({ title: 'Not Found', status: 404 }, { status: 404 })),
  )
}

function movie(id: number, title: string): MediaSearchItem {
  return {
    id,
    kind: 'movie',
    title,
    originalTitle: title,
    overview: '',
    posterUrl: null,
    backdropUrl: null,
    releaseYear: '2021',
    rating: 8,
    genres: [],
  }
}

function person(id: number, name: string) {
  return { id, name, knownForDepartment: 'Directing', portraitUrl: null, knownFor: ['Dune', 'Arrival', 'Sicario'] }
}

function album(id: string, title: string) {
  return {
    mediaKey: `airmeta:album:${id}`,
    resourceType: 'album',
    albumId: id,
    title,
    artist: 'Hans Zimmer',
    artists: [],
    firstReleaseDate: null,
    releaseYear: '2021',
    releaseDate: null,
    country: null,
    primaryType: 'Album',
    secondaryTypes: [],
    disambiguation: null,
    coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
  }
}

function book(id: string, title: string) {
  return {
    mediaKey: `airmeta:book:ol-${id}`,
    title,
    authors: ['Frank Herbert'],
    languages: [],
    firstPublishYear: 1965,
    coverUrl: null,
    isbnCandidates: [],
    editionKeys: [],
    aliases: [],
  }
}
