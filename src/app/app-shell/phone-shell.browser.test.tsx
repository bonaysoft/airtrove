import type { IndexerActivity, IndexerSummary } from '@shared/types/acquisition'
import type { RequestSummary } from '@shared/types/requests'
import { screen } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { worker } from '@/test/msw-browser'
import { renderRoutes } from '@/test/render-routes'

const SAFE_AREAS = { '--safe-top': '47px', '--safe-bottom': '34px' }

beforeEach(() => page.viewport(390, 844))
afterEach(async () => {
  for (const name of Object.keys(SAFE_AREAS)) document.documentElement.style.removeProperty(name)
  await page.viewport(1280, 720)
})

function box(element: Element) {
  return element.getBoundingClientRect()
}

test('a phone has the content in its tab bar and everything else in Settings [spec: phone/tab-bar]', async () => {
  worker.use(http.get('/auth/list-sessions', () => HttpResponse.json([])))
  worker.use(http.get('/auth/passkey/list-user-passkeys', () => HttpResponse.json([])))
  worker.use(http.get('/auth/get-session', () => HttpResponse.json(null)))
  const { router } = renderRoutes(worker, '/calendar')
  const tabs = page.getByRole('navigation', { name: 'Tab bar' })
  await expect.element(tabs).toBeVisible()
  expect(
    tabs
      .getByRole('link')
      .elements()
      .map((tab) => tab.textContent),
  ).toEqual(['Home', 'Films & Series', 'Music', 'Books'])

  await page.getByRole('link', { name: 'Settings' }).click()
  await expect.element(page.getByRole('navigation', { name: 'Admin' })).toBeVisible()
  expect(document.documentElement.scrollWidth).toBe(390)
  await page.getByRole('link', { name: 'Account' }).click()
  await expect.element(page.getByRole('heading', { level: 2, name: 'Account' })).toBeVisible()
  expect(screen.queryByRole('heading', { level: 2, name: 'Players' })).toBeNull()

  await page.getByRole('link', { name: 'Back' }).click()
  await expect.element(page.getByRole('navigation', { name: 'Mine' })).toBeVisible()
  await page.getByRole('link', { name: 'Requests', exact: true }).click()
  await expect.poll(() => router.state.location.pathname).toBe('/requests')
  await page.getByRole('link', { name: 'Back' }).click()
  await expect.poll(() => router.state.location.pathname).toBe('/settings')
})

test('the top bar, the tabs and the end of a page stay clear of what the phone keeps [spec: phone/safe-areas]', async () => {
  for (const [name, value] of Object.entries(SAFE_AREAS)) document.documentElement.style.setProperty(name, value)
  renderRoutes(worker, '/settings')
  const tabs = page.getByRole('navigation', { name: 'Tab bar' })
  await expect.element(tabs).toBeVisible()
  expect(box(tabs.element()).bottom).toBe(844)
  for (const tab of tabs.getByRole('link').elements()) expect(box(tab).bottom).toBeLessThanOrEqual(844 - 34)
  expect(box(page.getByRole('link', { name: 'Settings' }).element()).top).toBeGreaterThanOrEqual(47)

  const signOut = page.getByRole('button', { name: 'Sign out' })
  await expect.element(signOut).toBeVisible()
  const scroller = document.querySelector('[data-page-scroller]') as HTMLElement
  scroller.scrollTop = scroller.scrollHeight
  await expect.poll(() => box(signOut.element()).bottom).toBeLessThanOrEqual(box(tabs.element()).top)
})

test('a tablet held upright opens the whole sidebar over the page, and keeps it open sideways [spec: phone/tablet-sidebar]', async () => {
  for (const [name, value] of Object.entries(SAFE_AREAS)) document.documentElement.style.setProperty(name, value)
  await page.viewport(820, 1180)
  const { router } = renderRoutes(worker, '/admin/storages')
  const open = page.getByRole('button', { name: 'Open the sidebar' })
  const sidebar = page.getByRole('dialog', { name: 'Sidebar' })
  await expect.element(open).toBeVisible()
  expect(box(document.querySelector('header') as Element).width).toBe(820)
  expect(box(open.element()).top).toBeGreaterThanOrEqual(47)
  expect(screen.queryByRole('navigation', { name: 'Tab bar' })).toBeNull()
  const pageTabs = page.getByRole('navigation', { name: 'Storages' }).element()
  expect(pageTabs.clientWidth).toBe(pageTabs.scrollWidth)

  await open.click()
  await expect.element(sidebar).toBeVisible()
  expect(sidebar.getByRole('listitem').elements().length).toBeGreaterThan(12)
  await sidebar.getByRole('link', { name: 'Calendar' }).click()
  await expect.poll(() => router.state.location.pathname).toBe('/calendar')
  await expect.element(sidebar).not.toBeInTheDocument()

  await open.click()
  await expect.element(sidebar).toBeVisible()
  await page.elementLocator(document.body).click({ position: { x: 700, y: 600 } })
  await expect.element(sidebar).not.toBeInTheDocument()

  await open.click()
  await page.viewport(1180, 820)
  await expect.element(page.getByRole('list', { name: 'Main navigation' })).toBeVisible()
  await expect.element(sidebar).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Open the sidebar' })).toBeNull()
})

test('only the page between the bars scrolls, and going back returns to its place [spec: phone/page-scrolls-inside]', async () => {
  const { router } = renderRoutes(worker, '/settings')
  const heading = page.getByRole('heading', { level: 1, name: 'Settings' })
  await expect.element(page.getByRole('navigation', { name: 'Admin' })).toBeVisible()
  const scroller = document.querySelector('[data-page-scroller]') as HTMLElement
  const top = box(heading.element()).top
  expect(document.documentElement.scrollHeight).toBe(844)
  expect(getComputedStyle(document.documentElement).overscrollBehaviorY).toBe('none')
  expect(box(scroller).bottom).toBe(box(page.getByRole('navigation', { name: 'Tab bar' }).element()).top)
  expect(box(scroller).top).toBe(box(document.querySelector('header') as Element).bottom)

  scroller.scrollTop = 200
  await expect.poll(() => scroller.scrollTop).toBe(200)
  expect(box(heading.element()).top).toBe(top)
  await new Promise(requestAnimationFrame)
  await router.navigate('/admin/storages')
  await expect.element(page.getByRole('heading', { level: 1, name: 'Storages' })).toBeVisible()
  expect(scroller.scrollTop).toBe(0)
  await router.navigate(-1)
  await expect.element(page.getByRole('navigation', { name: 'Admin' })).toBeVisible()
  await expect.poll(() => scroller.scrollTop).toBe(200)
})

const longRequest: RequestSummary = {
  id: 'req-1',
  mediaKey: 'tmdb:movie:872585',
  kind: 'movie',
  seasonNumber: null,
  bookFormat: null,
  subscriptionId: null,
  title: 'The Assassination of Jesse James by the Coward Robert Ford',
  year: '2007',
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

function expectNothingSideways() {
  const scroller = document.querySelector('[data-page-scroller]') as HTMLElement
  expect(scroller.scrollWidth).toBe(scroller.clientWidth)
  expect(getComputedStyle(scroller).overflowX).toBe('hidden')
}

test('requests with long titles leave the home page nowhere to go sideways [spec: phone/page-scrolls-inside]', async () => {
  await page.viewport(375, 812)
  worker.use(
    http.get('/api/continue-watching', () => HttpResponse.json({ items: [] })),
    http.get('/api/recent-library-titles', () => HttpResponse.json({ items: [] })),
    http.get('/api/collections/smart-top-rated', () => HttpResponse.json({ title: 'Not found.' }, { status: 404 })),
    http.get('/api/charts/:chart/entries', () =>
      HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
    ),
    http.get('/api/requests', () =>
      HttpResponse.json({
        items: [longRequest],
        pagination: { page: 1, pageSize: 30, totalItems: 1, totalPages: 1 },
      }),
    ),
  )
  renderRoutes(worker, '/')
  const requests = page.getByRole('region', { name: 'My requests' })
  await expect.element(requests).toBeVisible()
  expect(box(requests.getByRole('listitem').element()).right).toBe(375 - 16)
  expectNothingSideways()
})

test('an indexer keeps its state and its controls on the screen of a phone [spec: phone/page-scrolls-inside]', async () => {
  await page.viewport(375, 812)
  const indexer: IndexerSummary = {
    id: 'knaben-1',
    description: 'Knaben public torrent search',
    kind: 'knaben',
    endpoint: 'https://api.knaben.org/v1',
    enabled: true,
    builtIn: false,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    priority: 1,
    serves: ['movie'],
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  }
  const activity: IndexerActivity = {
    indexerId: indexer.id,
    checks: [],
    averageLatencyMs: 439,
    failingSince: null,
    requestsFoundThisWeek: 0,
    averageResults: null,
  }
  worker.use(
    http.get('/api/indexers', () => HttpResponse.json({ items: [indexer] })),
    http.get('/api/indexer-activity', () => HttpResponse.json({ items: [activity] })),
    http.get('/api/edition', () => HttpResponse.json({ edition: 'community', usage: [] })),
  )
  renderRoutes(worker, '/admin/indexers')
  await expect.element(page.getByText('439 ms average')).toBeVisible()
  expectNothingSideways()
})

function touch(target: Element, travel: number) {
  const { left, top } = box(target)
  const at = (x: number) => new Touch({ identifier: 1, target, clientX: left + 20 + x, clientY: top + 20 })
  const send = (type: string, touches: Touch[]) =>
    target.dispatchEvent(new TouchEvent(type, { touches, bubbles: true, cancelable: true }))
  send('touchstart', [at(0)])
  if (travel > 0) send('touchmove', [at(travel)])
  send('touchend', [])
  target.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }))
}

test('a finger that slides over a link does not open it, and a tap does [spec: phone/swipe-is-no-tap]', async () => {
  const { router } = renderRoutes(worker, '/settings')
  const link = page.getByRole('navigation', { name: 'Mine' }).getByRole('link', { name: 'Requests', exact: true })
  await expect.element(link).toBeVisible()
  touch(link.element(), 25)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(router.state.location.pathname).toBe('/settings')
  touch(link.element(), 4)
  await expect.poll(() => router.state.location.pathname).toBe('/requests')
})
