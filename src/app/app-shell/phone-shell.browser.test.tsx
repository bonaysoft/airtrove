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
