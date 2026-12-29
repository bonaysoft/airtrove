import type { InboxMessage } from '@shared/types/notifications'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { openLive, server } from '@/test/msw'
import { renderApp } from '@/test/render-app'
import { isNavigationItemActive, navigationGroups } from './navigation'

const contentItems = ['Home', 'Films & Series', 'Music', 'Books']
const mineItems = ['Requests', 'Calendar', 'Playlists']
const adminItems = [
  'Overview',
  'Request approvals',
  'Storages',
  'Downloads',
  'Indexing',
  'Metadata',
  'Users',
  'Notifications',
  'Background tasks',
  'Site',
]

function onPhone() {
  return vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query === '(width < 44rem)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  )
}

describe('app navigation', () => {
  it('lists content first and shows the Admin group only to administrators, on desktop and phone [spec: auth/admin-pages-hidden]', async () => {
    for (const role of ['admin', 'user'] as const) {
      const view = renderApp('/books/saved', { role })
      await screen.findByRole('heading', { level: 1, name: 'Books' })
      const expected =
        role === 'admin'
          ? { groups: ['Mine', 'Admin'], items: [...contentItems, ...mineItems, ...adminItems] }
          : { groups: ['Mine'], items: [...contentItems, ...mineItems] }

      const desktopMenu = screen.getByRole('list', { name: 'Main navigation' })
      expect(menuGroups(desktopMenu)).toEqual(expected.groups)
      expect(menuItems(desktopMenu)).toEqual(expected.items)
      expect(activeItems(desktopMenu)).toEqual(['Books'])

      view.unmount()

      const phone = onPhone()
      const phoneView = renderApp('/settings', { role })
      const tabs = within(await screen.findByRole('navigation', { name: 'Tab bar' })).getAllByRole('link')
      expect(tabs.map((tab) => tab.textContent)).toEqual(contentItems)
      const mine = within(screen.getByRole('navigation', { name: 'Mine' })).getAllByRole('link')
      expect(mine.map((link) => link.textContent)).toEqual(mineItems)
      const admin = screen.queryByRole('navigation', { name: 'Admin' })
      expect(
        admin &&
          within(admin)
            .getAllByRole('link')
            .map((link) => link.textContent),
      ).toEqual(role === 'admin' ? adminItems : null)
      phoneView.unmount()
      phone.mockRestore()
    }

    const { router } = renderApp('/requests', { role: 'admin' })
    const menu = await screen.findByRole('list', { name: 'Main navigation' })
    await waitFor(() => expect(activeItems(menu)).toEqual(['Requests']))
    fireEvent.click(within(menu).getByRole('link', { name: /^Request approvals/ }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/requests'))
    expect(activeItems(menu)).toEqual(['Request approvals'])
  })

  it('the bell in the top bar opens the inbox [spec: notifications/inbox-bell]', async () => {
    const live: Array<(data: string) => void> = []
    server.use(openLive(({ client }) => live.push((data) => client.send(data))))
    const messages = [
      inboxMessage({ id: 'm3', title: 'Request ready', text: 'Dune is in the library.', link: '/requests' }),
      inboxMessage({ id: 'm2', title: 'New episodes', text: 'Severance season 2 episode 3 arrived.' }),
      inboxMessage({ id: 'm1', title: 'Request declined', text: 'Old.', read: true }),
    ]
    const reads: string[] = []
    server.use(
      http.get('/api/account/inbox/messages', () =>
        HttpResponse.json({
          items: messages,
          unreadCount: messages.filter((message) => !message.read).length,
          pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 },
        }),
      ),
      http.patch('/api/account/inbox/messages/:id', ({ params }) => {
        reads.push(String(params.id))
        const message = messages.find((item) => item.id === params.id)
        if (message) message.read = true
        return new HttpResponse(null, { status: 204 })
      }),
      http.put('/api/account/inbox/read-marker', () => {
        reads.push('all')
        for (const message of messages) message.read = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { router } = renderApp('/books/saved', { role: 'user' })

    const bell = await screen.findByRole('button', { name: 'Inbox: 2 unread' })
    expect(bell.closest('header')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Activity/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /search task/i })).toBeNull()
    fireEvent.click(bell)
    const panel = await screen.findByRole('region', { name: 'Inbox' })
    const rows = within(within(panel).getByRole('list')).getAllByRole('button')
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^Unread Request ready/),
      expect.stringMatching(/^Unread New episodes/),
      expect.stringMatching(/^Request declined/),
    ])

    fireEvent.click(within(panel).getByRole('button', { name: /Request ready/ }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/requests'))
    await waitFor(() => expect(reads).toEqual(['m3']))
    expect(await screen.findByRole('button', { name: 'Inbox: 1 unread' })).toBeInTheDocument()

    messages.unshift(inboxMessage({ id: 'm4', title: 'New request', text: 'Someone asked for Alien.' }))
    await waitFor(() => expect(live.length).toBeGreaterThan(0))
    for (const send of live) send(JSON.stringify({ type: 'inbox.changed' }))
    expect(await screen.findByRole('button', { name: 'Inbox: 2 unread' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Inbox: 2 unread' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }))
    expect(await screen.findByRole('button', { name: 'Inbox' })).toBeInTheDocument()
    expect(reads).toContain('all')
  })

  it("sends old Library addresses to each kind's Saved tab and keeps one highlighted rail entry", async () => {
    const { router } = renderApp('/library/books')
    await waitFor(() => expect(router.state.location.pathname).toBe('/books/saved'))
    expect(await screen.findByRole('link', { name: 'Saved', current: 'page' })).toBeInTheDocument()
    expect(activeItems(screen.getByRole('list', { name: 'Main navigation' }))).toEqual(['Books'])

    await act(() => router.navigate('/library/music'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/music/saved'))
    expect(await screen.findByRole('link', { name: 'Saved', current: 'page' })).toBeInTheDocument()
    expect(activeItems(screen.getByRole('list', { name: 'Main navigation' }))).toEqual(['Music'])

    await act(() => router.navigate('/library'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/films/saved'))
    expect(await screen.findByRole('link', { name: 'Saved', current: 'page' })).toBeInTheDocument()
    expect(activeItems(screen.getByRole('list', { name: 'Main navigation' }))).toEqual(['Films & Series'])
  })

  it('summarises, filters and clears completed downloads from the header [spec: downloads/list/summary-and-filters]', async () => {
    let tasks = [
      download('running-1', 'running', 512),
      download('completed-1', 'completed', 0),
      download('completed-2', 'completed', 0),
      download('failed-1', 'failed', 0),
    ]
    const deleted: string[] = []
    const overview = () => {
      const count = (status?: string) => tasks.filter((task) => !status || task.status === status).length
      return {
        counts: {
          all: count(),
          running: count('running'),
          paused: count('paused'),
          completed: count('completed'),
          failed: count('failed'),
          canceled: count('canceled'),
        },
        downloadBps: tasks
          .filter((task) => task.status === 'running')
          .reduce((sum, task) => sum + task.progress.downloadBps, 0),
        storageUploadBps: 2048,
      }
    }
    server.use(
      http.get('/api/download-overview', () => HttpResponse.json(overview())),
      http.get('/api/downloads', ({ request }) => {
        const url = new URL(request.url)
        const status = url.searchParams.get('status')
        const pageSize = Number(url.searchParams.get('pageSize'))
        const matching = tasks.filter((task) => !status || task.status === status)
        return HttpResponse.json({
          items: matching.slice(0, pageSize),
          pagination: { page: 1, pageSize, totalItems: matching.length, totalPages: 1 },
        })
      }),
      http.delete('/api/downloads/:id', ({ params }) => {
        deleted.push(String(params.id))
        tasks = tasks.filter((task) => task.id !== params.id)
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { router } = renderApp('/downloads')

    await screen.findByRole('heading', { level: 1, name: 'Downloads' })
    const header = pageHeader('Downloads')
    expect((await within(header).findByText('1 active')).parentElement).toHaveTextContent(/512 B\/s.*2 KB\/s/)
    const statuses = within(header).getByRole('group', { name: 'Status' })
    await waitFor(() =>
      expect(
        within(statuses)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['All4', 'In progress1', 'Paused0', 'Completed2', 'Failed1', 'Canceled0']),
    )
    expect(await screen.findAllByRole('article')).toHaveLength(4)

    fireEvent.click(within(statuses).getByRole('button', { name: /^Completed/ }))
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(2))
    expect(router.state.location.search).toBe('?status=completed')

    fireEvent.click(within(header).getByRole('button', { name: 'Clear completed' }))
    await waitFor(() =>
      expect(within(statuses).getByRole('button', { name: /^Completed/ })).toHaveTextContent('Completed0'),
    )
    expect(deleted.sort()).toEqual(['completed-1', 'completed-2'])
    expect(within(statuses).getByRole('button', { name: /^All/ })).toHaveTextContent('All2')
    expect(screen.queryAllByRole('article')).toHaveLength(0)
    expect(within(header).getByRole('button', { name: 'Clear completed' })).toBeDisabled()
  })
})

function pageHeader(title: string) {
  const header = screen.getByRole('heading', { level: 1, name: title }).closest('header')
  if (!header) throw new Error(`Expected the ${title} page header.`)
  return header
}

function menuGroups(menu: HTMLElement) {
  return Array.from(menu.querySelectorAll('[data-nav-group-label]'), (label) => label.textContent)
}

function menuItems(menu: HTMLElement) {
  return within(menu)
    .getAllByRole('link')
    .map((link) => link.textContent)
}

function activeItems(menu: HTMLElement) {
  return within(menu)
    .getAllByRole('link')
    .filter((link) => link.getAttribute('aria-current') === 'page')
    .map((link) => link.textContent)
}

function download(id: string, status: 'running' | 'completed' | 'failed', downloadBps: number) {
  return {
    id,
    resourceRef: 'torrent-ref:v1:test',
    resourceKind: 'search_result',
    resourceKey: `release:${id}`,
    downloaderId: 'zpan-1',
    downloaderName: 'ZPan',
    downloaderKind: 'agent',
    managementSupported: true,
    monitoringSupported: true,
    submissionRecoverySupported: true,
    pollingRequired: false,
    sourceType: 'magnet',
    name: `Fixture ${id}`,
    targetFolder: '/media',
    category: null,
    tags: [],
    status,
    stage: status === 'running' ? 'downloading' : null,
    progress: {
      downloadedBytes: 100,
      storageUploadedBytes: 0,
      totalBytes: 1_000,
      downloadBps,
      storageUploadBps: 0,
    },
    result: null,
    error: null,
    leftOutFiles: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    completedAt: null,
    links: {},
  }
}

describe('isNavigationItemActive', () => {
  it('highlights the admin overview only on its own address, not on the admin pages under it', () => {
    const overview = navigationGroups
      .flatMap((group) => group.items)
      .find((item) => item.labelKey === 'navAdminOverview')
    if (!overview) throw new Error('Expected the overview item.')
    expect(overview.to).toBe('/admin')
    expect(isNavigationItemActive(overview, { pathname: '/admin' }, true)).toBe(true)
    expect(isNavigationItemActive(overview, { pathname: '/admin/storages' }, true)).toBe(false)
  })
})

describe('the user menu', () => {
  it('switches the appearance, the same choice as Settings › Account [spec: appearance/follows-device-until-chosen]', async () => {
    window.localStorage.removeItem('theme')
    renderApp('/books/saved', { role: 'user' })
    await screen.findByRole('heading', { level: 1, name: 'Books' })

    fireEvent.click(screen.getAllByRole('button', { name: /Test User/ })[0] as HTMLElement)
    const appearance = await screen.findByRole('menuitem', { name: /Appearance/ })
    expect(appearance).toHaveTextContent('System')

    fireEvent.click(appearance)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Light' }))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(window.localStorage.getItem('theme')).toBe('light')
  })
})

function inboxMessage(input: Partial<InboxMessage> & Pick<InboxMessage, 'id' | 'title' | 'text'>): InboxMessage {
  return {
    event: 'request-completed',
    link: null,
    read: false,
    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    ...input,
  }
}
