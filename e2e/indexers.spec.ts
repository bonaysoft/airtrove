import type { IncomingMessage, ServerResponse } from 'node:http'
import type { APIRequestContext } from '@playwright/test'
import { ensurePro } from './support/pro'
import { expect, type Rig, test } from './support/stream-fixtures'

const STANDARD_CAPS = `<caps>
  <searching>
    <search available="yes" supportedParams="q" />
    <tv-search available="yes" supportedParams="q,season,ep" />
    <book-search available="yes" supportedParams="q" />
  </searching>
  <categories><category id="5000" name="TV" /><category id="7000" name="Books" /></categories>
</caps>`
const ROUTED_CAPS = '<caps><routing version="1" kinds="album,song" protocols="torrent" direct="yes" /></caps>'
const PROWLARR_INDEXERS = [
  { enable: true, protocol: 'torrent', capabilities: { categories: [{ id: 2000, subCategories: [{ id: 2040 }] }] } },
  { enable: false, protocol: 'torrent', capabilities: { categories: [{ id: 3000 }] } },
]

function indexerServices(port: number) {
  const origin = `http://outside.localtest.me:${port}`
  return {
    origin,
    handle(req: IncomingMessage, res: ServerResponse) {
      const url = new URL(req.url ?? '/', origin)
      if (url.pathname === '/standard/api' && url.searchParams.get('t') === 'caps')
        return res.writeHead(200, { 'Content-Type': 'application/xml' }).end(STANDARD_CAPS)
      if (url.pathname === '/routed/api' && url.searchParams.get('t') === 'caps')
        return res.writeHead(200, { 'Content-Type': 'application/xml' }).end(ROUTED_CAPS)
      if (url.pathname === '/api/v1/indexer' && req.headers['x-api-key'] === 'prowlarr-key')
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(PROWLARR_INDEXERS))
      return res.writeHead(404).end()
    },
  }
}

async function addIndexer(api: APIRequestContext, rig: Rig, data: Record<string, unknown>) {
  const created = await api.post('/api/indexers', {
    data: { enabled: true, credentials: {}, options: {}, ...data },
  })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = (await created.json()) as { id: string }
  rig.defer(() => api.delete(`/api/indexers/${id}`))
}

test('each indexer shows the media kinds it serves, and one whose capabilities could not be read says so [spec: indexing/indexers/capabilities-shown]', async ({
  page,
  stack,
  rig,
}, testInfo) => {
  await ensurePro(page, stack.cloud)
  const services = indexerServices(stack.outside.port)
  rig.defer(stack.outside.lend(services.handle))
  const api = page.request
  const { origin } = services
  await addIndexer(api, rig, { kind: 'torznab', description: 'Standard Torznab', endpoint: `${origin}/standard` })
  await addIndexer(api, rig, { kind: 'torznab', description: 'Routed Torznab', endpoint: `${origin}/routed` })
  await addIndexer(api, rig, {
    kind: 'prowlarr',
    description: 'Prowlarr sites',
    endpoint: origin,
    credentials: { apiKey: 'prowlarr-key' },
  })
  await addIndexer(api, rig, { kind: 'torznab', description: 'Gone Torznab', endpoint: `${origin}/gone` })

  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/admin/indexers')
  const card = (text: string) => page.getByRole('region').filter({ hasText: text })
  const serves = (text: string) => card(text).getByRole('list', { name: 'Serves' }).getByRole('listitem')

  await expect(serves('Standard Torznab')).toHaveText(['Series', 'Ebooks'])
  await expect(serves('Routed Torznab')).toHaveText(['Albums', 'Songs'])
  await expect(serves('Prowlarr sites')).toHaveText(['Films'])
  await expect(
    page.getByRole('region', { name: 'YTS' }).getByRole('list', { name: 'Serves' }).getByRole('listitem'),
  ).toHaveText(['Films'])
  await expect(card('Gone Torznab').getByText("Couldn't read what it serves")).toBeVisible()
  await expect(card('Gone Torznab').getByRole('list', { name: 'Serves' })).toHaveCount(0)

  await page.screenshot({ path: testInfo.outputPath('indexers-light.png'), fullPage: true })
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor))
    .toBe('rgb(12, 11, 10)')
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)))
  await page.screenshot({ path: testInfo.outputPath('indexers-dark.png'), fullPage: true })
})
