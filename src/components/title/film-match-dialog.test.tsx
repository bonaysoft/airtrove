import type { MediaDetails, MediaSearchItem } from '@shared/types/metadata'
import type { TitleAvailability } from '@shared/types/views'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { noAvailability, renderApp } from '@/test/render-app'

const FILM = 693134
const RIGHT = 9502

function summary(id: number, title: string): MediaSearchItem {
  return {
    id,
    kind: 'movie',
    title,
    originalTitle: title,
    overview: '',
    posterUrl: null,
    backdropUrl: null,
    releaseYear: '2024',
    rating: 8.2,
    genres: [],
  }
}

function details(id = FILM, title = 'Dune: Part Two'): MediaDetails {
  return {
    ...summary(id, title),
    aliases: [],
    englishTitle: title,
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
    ids: { tmdb: String(id), imdb: null, tvdb: null },
  }
}

function serveTitle(availability: TitleAvailability) {
  server.use(
    http.get(`/api/catalog/movies/${FILM}`, () => HttpResponse.json(details())),
    http.get(`/api/catalog/movies/${FILM}/extras`, () =>
      HttpResponse.json({ collection: null, directorFilms: [], externalRatings: [] }),
    ),
    http.get(`/api/catalog/movies/${RIGHT}`, () => HttpResponse.json(details(RIGHT, 'Right Film'))),
    http.get(`/api/catalog/movies/${RIGHT}/extras`, () =>
      HttpResponse.json({ collection: null, directorFilms: [], externalRatings: [] }),
    ),
    http.get('/api/availability', () => HttpResponse.json({ items: [availability] })),
    http.get('/api/catalog/items', () =>
      HttpResponse.json({
        items: [summary(FILM, 'Dune: Part Two'), summary(RIGHT, 'Right Film')],
      }),
    ),
  )
}

function withMatch(): TitleAvailability {
  return {
    ...noAvailability(`tmdb:movie:${FILM}`),
    filmMatches: [{ source: 'douban', sourceId: '9401' }],
  }
}

describe('film match dialog', () => {
  it('corrects an imported film from More and lands on the right title [spec: imports/correct-match-page]', async () => {
    serveTitle(withMatch())
    const writes: Array<{ source: string; sourceId: string; body: unknown }> = []
    server.use(
      http.put('/api/film-matches/:source/:sourceId', async ({ request, params }) => {
        const body = (await request.json()) as { mediaKey: string | null }
        writes.push({ source: String(params.source), sourceId: String(params.sourceId), body })
        return HttpResponse.json({ source: params.source, sourceId: params.sourceId, mediaKey: body.mediaKey })
      }),
    )
    const { router } = renderApp(`/movies/${FILM}`, { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Not the right film?' }))
    const dialog = await screen.findByRole('dialog', { name: 'Not the right film?' })
    expect(within(dialog).getByRole('link', { name: 'View entry 9401 on Douban' })).toHaveAttribute(
      'href',
      'https://movie.douban.com/subject/9401/',
    )
    fireEvent.change(within(dialog).getByLabelText('Search for a title'), { target: { value: 'Right' } })
    fireEvent.submit(within(dialog).getByLabelText('Search for a title').closest('form') as HTMLFormElement)
    expect(await within(dialog).findByText('Right Film')).toBeInTheDocument()
    expect(within(dialog).queryByText('Dune: Part Two')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: /Right Film/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use this title' }))

    await waitFor(() =>
      expect(writes).toEqual([{ source: 'douban', sourceId: '9401', body: { mediaKey: `tmdb:movie:${RIGHT}` } }]),
    )
    await waitFor(() => expect(router.state.location.pathname).toBe(`/movies/${RIGHT}`))
    expect(await screen.findByText('Changed to “Right Film”')).toBeInTheDocument()
  })

  it('offers the entry only when the title has an imported entry to correct', async () => {
    serveTitle(noAvailability(`tmdb:movie:${FILM}`))
    renderApp(`/movies/${FILM}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(await screen.findByRole('menuitem', { name: 'Open on TMDB' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Not the right film?' })).toBeNull()
  })

  it('offers the same on the page of a film that can no longer be found', async () => {
    serveTitle(withMatch())
    server.use(
      http.get(`/api/catalog/movies/${FILM}`, () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/not-found',
            title: 'Resource not found',
            status: 404,
            detail: 'Not found',
          },
          { status: 404 },
        ),
      ),
    )
    renderApp(`/movies/${FILM}`, { role: 'user' })
    const button = await screen.findByRole('button', { name: 'Not the right film?' })
    fireEvent.click(button)
    expect(await screen.findByRole('dialog', { name: 'Not the right film?' })).toBeInTheDocument()
  })

  it('offers nothing on a missing film page without an imported entry', async () => {
    serveTitle(noAvailability(`tmdb:movie:${FILM}`))
    server.use(
      http.get(`/api/catalog/movies/${FILM}`, () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/not-found',
            title: 'Resource not found',
            status: 404,
            detail: 'Not found',
          },
          { status: 404 },
        ),
      ),
    )
    renderApp(`/movies/${FILM}`, { role: 'user' })
    expect(await screen.findByText('Not found')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Not the right film?' })).toBeNull()
  })

  it('shows a failure inside the dialog and keeps it open', async () => {
    serveTitle(withMatch())
    server.use(
      http.put('/api/film-matches/:source/:sourceId', () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/validation-error',
            title: 'Request validation failed',
            status: 422,
            detail: 'The metadata service does not know this work.',
          },
          { status: 422 },
        ),
      ),
    )
    renderApp(`/movies/${FILM}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Not the right film?' }))
    const dialog = await screen.findByRole('dialog', { name: 'Not the right film?' })
    fireEvent.change(within(dialog).getByLabelText('Search for a title'), { target: { value: 'Right' } })
    fireEvent.submit(within(dialog).getByLabelText('Search for a title').closest('form') as HTMLFormElement)
    fireEvent.click(await within(dialog).findByRole('button', { name: /Right Film/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use this title' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The metadata service does not know this work.')
    expect(screen.getByRole('dialog', { name: 'Not the right film?' })).toBeInTheDocument()
  })

  it('clears the match with none of these, and Undo sends the old key back', async () => {
    serveTitle(withMatch())
    const writes: Array<{ source: string; sourceId: string; body: unknown }> = []
    server.use(
      http.put('/api/film-matches/:source/:sourceId', async ({ request, params }) => {
        const body = (await request.json()) as { mediaKey: string | null }
        writes.push({ source: String(params.source), sourceId: String(params.sourceId), body })
        return HttpResponse.json({ source: params.source, sourceId: params.sourceId, mediaKey: body.mediaKey })
      }),
    )
    renderApp(`/movies/${FILM}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Not the right film?' }))
    const dialog = await screen.findByRole('dialog', { name: 'Not the right film?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'None of these' }))

    await waitFor(() => expect(writes).toEqual([{ source: 'douban', sourceId: '9401', body: { mediaKey: null } }]))
    expect(await screen.findByText('Removed from your list. Later syncs will skip this entry.')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() =>
      expect(writes).toEqual([
        { source: 'douban', sourceId: '9401', body: { mediaKey: null } },
        { source: 'douban', sourceId: '9401', body: { mediaKey: `tmdb:movie:${FILM}` } },
      ]),
    )
    expect(await screen.findByText('Undone. The title returns to your list at the next sync.')).toBeInTheDocument()
  })

  it('clears the chosen title when a new search is submitted', async () => {
    serveTitle(withMatch())
    renderApp(`/movies/${FILM}`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Not the right film?' }))
    const dialog = await screen.findByRole('dialog', { name: 'Not the right film?' })
    const input = within(dialog).getByLabelText('Search for a title')
    fireEvent.change(input, { target: { value: 'Right' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    fireEvent.click(await within(dialog).findByRole('button', { name: /Right Film/ }))
    expect(within(dialog).getByRole('button', { name: 'Use this title' })).toBeEnabled()
    fireEvent.change(input, { target: { value: 'Other' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    expect(within(dialog).getByRole('button', { name: 'Use this title' })).toBeDisabled()
  })
})
