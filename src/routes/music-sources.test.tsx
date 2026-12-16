import type { MusicSourceSummary } from '@shared/types/acquisition'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const netease: MusicSourceSummary = {
  id: '0190a5e0-0000-7000-8000-000000000001',
  platform: 'netease',
  externalAccountId: '7',
  displayName: 'Household VIP',
  avatarUrl: null,
  status: 'connected',
  enabled: true,
  priority: 1,
  healthMessage: null,
  healthCheckedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
}

function serveSources(initial: MusicSourceSummary[]) {
  let items = [...initial]
  const patches: unknown[] = []
  const connections: unknown[] = []
  server.use(
    http.get('/api/edition', () => HttpResponse.json({ edition: 'community', usage: [] })),
    http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
    http.get('/api/indexer-activity', () => HttpResponse.json({ items: [] })),
    http.get('/api/music-sources', () => HttpResponse.json({ items })),
    http.get('/api/music-index', () =>
      HttpResponse.json({
        url: 'https://index.example',
        status: 'connected',
        sources: [
          { id: 'netease', name: 'NetEase', connected: true },
          { id: 'qqmusic', name: 'QQ Music', connected: false },
        ],
      }),
    ),
    http.patch('/api/music-sources/:id', async ({ params, request }) => {
      const patch = (await request.json()) as Partial<MusicSourceSummary>
      patches.push(patch)
      items = items.map((item) => (item.id === params.id ? { ...item, ...patch } : item))
      return HttpResponse.json(items.find((item) => item.id === params.id))
    }),
    http.delete('/api/music-sources/:id', ({ params }) => {
      items = items.filter((item) => item.id !== params.id)
      return new HttpResponse(null, { status: 204 })
    }),
    http.post('/api/music-index/connections', async ({ request }) => {
      connections.push(await request.json())
      items = [netease]
      return HttpResponse.json(netease, { status: 201 })
    }),
  )
  return { patches, connections }
}

describe('Music sources [spec: music/get/sources-set-up]', () => {
  it('enables an account already signed in at the index [spec: music/index/connection]', async () => {
    const served = serveSources([])
    renderApp('/admin/indexers?tab=sources')

    expect(await screen.findByText('No music sources yet')).toBeVisible()
    expect(await screen.findByRole('link', { name: 'Manage platform accounts' })).toHaveAttribute(
      'href',
      'https://index.example',
    )
    expect(screen.getByRole('button', { name: 'Check the connection of Music index' })).toBeEnabled()
    expect(screen.queryByText(/Add a music service's paid account/)).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Add music source' })[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: /Netease Cloud Music/ }))

    await waitFor(() => expect(served.connections).toEqual([{ platform: 'netease' }]))
    const row = await screen.findByRole('region', { name: 'Netease Cloud Music' }, { timeout: 5_000 })
    expect(within(row).getByText('Household VIP')).toBeVisible()
    expect(within(row).getByText('Working')).toBeVisible()
    expect(within(row).getByLabelText('Priority')).toHaveValue(1)
    expect(within(row).getByRole('switch', { name: 'Use Netease Cloud Music' })).toBeChecked()
  })

  it('shows a signed out service without collecting sign-in details [spec: music/get/qq-music-source-failure]', async () => {
    serveSources([])
    renderApp('/admin/indexers?tab=sources')
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add music source' }))[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog')
    const qq = await within(dialog).findByRole('button', { name: /QQ Music/ })
    expect(qq).toBeDisabled()
    expect(qq).toHaveTextContent('Signed out')
    expect(within(dialog).getByRole('link', { name: 'Manage platform accounts' })).toHaveAttribute(
      'href',
      'https://index.example',
    )
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()
  })

  it.each([
    ['error', 'Could not connect to the music index'],
    ['unconfigured', 'MUSIC_INDEX_URL'],
  ])('explains an index connection in state %s', async (status, hint) => {
    serveSources([])
    server.use(http.get('/api/music-index', () => HttpResponse.json({ url: null, status, sources: [] })))
    renderApp('/admin/indexers?tab=sources')
    expect(await screen.findByRole('alert')).toHaveTextContent(hint)
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
  })

  it('requests the selected recording, keeps the submitted query and shows a failed request on the row', async () => {
    serveSources([netease])
    const requests: unknown[] = []
    server.use(
      http.get('/api/music-index-tracks', ({ request }) => {
        const title = new URL(request.url).searchParams.get('q')
        return HttpResponse.json({
          items: ['Original', 'Live'].map((album, id) => ({
            source: 'netease',
            id: String(id),
            title,
            album,
            artists: ['Band'],
            durationMs: 181000,
          })),
        })
      }),
      http.post('/api/music-index-requests', async ({ request }) => {
        requests.push(await request.json())
        return HttpResponse.json({ detail: 'Recording unavailable' }, { status: 409 })
      }),
    )
    renderApp('/admin/indexers?tab=sources')
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'A & B' } })
    fireEvent.submit(screen.getByRole('form', { name: 'Search by song name' }))
    const row = (await screen.findByText('Band · Live · 3:01')).closest('li')
    if (!row) throw new Error('Missing search result')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Other title' } })
    fireEvent.click(within(row).getByRole('button', { name: 'Request download' }))
    expect(await within(row).findByRole('alert')).toHaveTextContent('Recording unavailable')
    expect(requests).toEqual([{ source: 'netease', id: '1', q: 'A & B' }])
  })

  it('downloads a song locally without a node or library request', async () => {
    serveSources([netease])
    const downloads: unknown[] = []
    const href = '/api/downloads/local-1/content'
    server.use(
      http.get('/api/music-index-tracks', () =>
        HttpResponse.json({
          items: [{ source: 'netease', id: '19', title: 'Home', artists: ['Band'], album: null, durationMs: null }],
        }),
      ),
      http.post('/api/music-index-downloads', async ({ request }) => {
        downloads.push(await request.json())
        return HttpResponse.json({ kind: 'file', href, filename: 'Home.flac' }, { status: 201 })
      }),
    )
    const opened: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened.push(this.pathname)
      expect(this.referrerPolicy).toBe('no-referrer')
    })
    try {
      renderApp('/admin/indexers?tab=sources&q=Home')
      fireEvent.click(await screen.findByRole('button', { name: 'Download locally' }))
      await waitFor(() => expect(opened).toEqual([href]))
      expect(downloads).toEqual([{ source: 'netease', id: '19', q: 'Home' }])
      expect(screen.getByRole('button', { name: 'Request download' })).toBeEnabled()
    } finally {
      click.mockRestore()
    }
  })

  it('turns a source off, reorders it, shows one that must be signed in again, and removes it', async () => {
    const served = serveSources([
      { ...netease, status: 'reauth_required', healthMessage: 'The sign-in no longer works.' },
    ])
    renderApp('/admin/indexers?tab=sources')

    const row = await screen.findByRole('region', { name: 'Netease Cloud Music' })
    expect(within(row).getByText('Sign in again', { selector: 'span' })).toBeVisible()
    expect(within(row).getByText(/The sign-in expired/)).toBeVisible()
    expect(within(row).getByText(/Sign in again at the music index/)).toBeVisible()

    fireEvent.click(within(row).getByRole('switch', { name: 'Use Netease Cloud Music' }))
    await waitFor(() => expect(served.patches).toContainEqual({ enabled: false }))
    const priority = within(row).getByLabelText('Priority')
    fireEvent.change(priority, { target: { value: '3' } })
    fireEvent.blur(priority)
    await waitFor(() => expect(served.patches).toContainEqual({ priority: 3 }))

    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }))
    const confirm = await screen.findByRole('dialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('No music sources yet')).toBeVisible()
  })

  it('is not offered to a member who is not an administrator', async () => {
    serveSources([netease])
    renderApp('/admin/indexers?tab=sources', { role: 'user' })
    await waitFor(() => expect(screen.queryByText('Household VIP')).not.toBeInTheDocument())
    expect(screen.queryByText('Music sources')).not.toBeInTheDocument()
  })
})
