import { waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

function serveHome() {
  const emptyPage = { items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 1 } }
  server.use(
    http.get('/api/playback/continue-watching', () => HttpResponse.json({ items: [] })),
    http.get('/api/library/recent-titles', () => HttpResponse.json({ items: [] })),
    http.get('/api/collections/smart-top-rated', () =>
      HttpResponse.json({ title: 'Collection not found.' }, { status: 404 }),
    ),
    http.get('/api/charts/screen-trending/entries', () => HttpResponse.json(emptyPage)),
    http.get('/api/charts/albums-top/entries', () => HttpResponse.json(emptyPage)),
    http.get('/api/charts/books-trending/entries', () => HttpResponse.json(emptyPage)),
  )
}

describe('router', () => {
  it.each(['/storages', '/admin/instance', '/admin/license'])('sends the old address %s to /', async (path) => {
    serveHome()
    const { router, unmount } = renderApp(path)
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    unmount()
  })
})
