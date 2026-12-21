import { HttpResponse, http } from 'msw'
import { afterEach, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { editionSummary } from '@/test/edition'
import { worker } from '@/test/msw-browser'
import { renderRoutes } from '@/test/render-routes'

function serveSite() {
  worker.use(
    http.get('/api/instance-settings', () =>
      HttpResponse.json({
        site: { origin: 'https://first.app.test', source: 'setting' },
        mail: { available: true, from: null },
        streaming: { available: true },
        trakt: { clientId: null, configured: false },
        stremioLiveStreamLimit: 2,
        pauseLimitMinutes: 30,
      }),
    ),
    http.get('/api/edition', () => HttpResponse.json(editionSummary())),
    http.get('/api/license', () => HttpResponse.json({ manageUrl: 'https://cloud.test/instances', services: [] })),
    http.get('/api/downloader-order', () => HttpResponse.json({ items: [] })),
  )
}

function overflowCue() {
  return document.querySelector('[data-sidebar-overflow="true"]')
}

afterEach(async () => {
  await page.viewport(1280, 720)
})

test('the sidebar fades its bottom edge while more items are below [spec: navigation/sidebar-overflow-cue]', async () => {
  serveSite()
  for (const [width, height] of [
    [1280, 680],
    [1440, 830],
  ]) {
    await page.viewport(width, height)
    const view = renderRoutes(worker, '/admin/site')
    await expect.element(page.getByRole('heading', { level: 1, name: 'Site' })).toBeVisible()
    const scroller = document.querySelector<HTMLElement>('[data-sidebar-scroller]')
    expect(scroller).not.toBeNull()
    if (!scroller) throw new Error('Expected the sidebar menu scroller.')
    await expect.poll(() => scroller.scrollHeight > scroller.clientHeight).toBe(true)
    await expect.poll(() => overflowCue() !== null).toBe(true)

    scroller.scrollTop = scroller.scrollHeight
    await expect.poll(() => overflowCue() === null).toBe(true)
    view.unmount()
  }

  await page.viewport(1440, 1200)
  renderRoutes(worker, '/admin/site')
  await expect.element(page.getByRole('heading', { level: 1, name: 'Site' })).toBeVisible()
  const scroller = document.querySelector<HTMLElement>('[data-sidebar-scroller]')
  expect(scroller).not.toBeNull()
  if (!scroller) throw new Error('Expected the sidebar menu scroller.')
  await expect.poll(() => scroller.scrollHeight <= scroller.clientHeight).toBe(true)
  await expect.poll(() => overflowCue() === null).toBe(true)
})
