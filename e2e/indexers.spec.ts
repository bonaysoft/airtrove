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
const MUSIC_CAPS =
  '<caps><searching><music-search available="yes" supportedParams="q,artist,album" /></searching></caps>'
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
      if (url.pathname === '/music/api' && url.searchParams.get('t') === 'caps')
        return res.writeHead(200, { 'Content-Type': 'application/xml' }).end(MUSIC_CAPS)
      if (url.pathname === '/api/v1/indexer' && req.headers['x-api-key'] === 'prowlarr-key')
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(PROWLARR_INDEXERS))
      return res.writeHead(404).end()
    },
  }
}

const BOOK_ID = '01a2963a-0983-7e92-ac03-856cf0994d01'
const NEWZNAB_CAPS = `<caps><searching><search available="yes" supportedParams="q" />
  <book-search available="yes" supportedParams="q" /></searching>
  <categories><category id="7000" name="Books" /></categories></caps>`

function usenetServices(port: number) {
  const origin = `http://outside.localtest.me:${port}`
  const searched: URLSearchParams[] = []
  const nzb = `<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><item>
    <title>Frank Herbert - Dune (1965) EPUB</title>
    <guid>${origin}/usenet/details/1</guid>
    <pubDate>Sun, 03 Mar 2024 10:00:00 +0000</pubDate>
    <enclosure url="${origin}/usenet/getnzb/1.nzb?apikey=nzb-key" length="2400000" type="application/x-nzb" />
    <newznab:attr name="category" value="7020" />
    <newznab:attr name="size" value="2400000" />
    <newznab:attr name="grabs" value="57" />
    <newznab:attr name="group" value="alt.binaries.e-book" />
    <newznab:attr name="usenetdate" value="Sat, 02 Mar 2024 08:00:00 +0000" />
  </item></channel></rss>`
  const torrent = `<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item>
    <title>Frank Herbert - Dune (1965) AZW3</title>
    <guid>dune-torrent</guid>
    <link>magnet:?xt=urn:btih:${'d'.repeat(40)}</link>
    <torznab:attr name="category" value="7020" />
    <torznab:attr name="seeders" value="12" />
    <torznab:attr name="size" value="1800000" />
  </item></channel></rss>`
  return {
    origin,
    searched,
    handle(req: IncomingMessage, res: ServerResponse) {
      const url = new URL(req.url ?? '/', origin)
      const xml = (body: string) => res.writeHead(200, { 'Content-Type': 'application/xml' }).end(body)
      if (url.pathname === `/api/book/works/${BOOK_ID}`)
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            requestedId: BOOK_ID,
            airmetaId: BOOK_ID,
            work: BOOK_ID,
            degraded: false,
            title: 'Dune',
            originalTitle: null,
            localizedTitle: null,
            authors: [{ airmetaId: 'author-herbert', id: 'OL1A', name: 'Frank Herbert' }],
            description: null,
            subjects: [],
            firstPublishYear: 1965,
            coverUrl: null,
            thumbnailUrl: null,
            isbns13: [],
            pages: null,
            publisher: null,
            series: null,
            translators: [],
            rating: null,
            editions: [],
          }),
        )
      if (url.pathname === '/usenet/api') {
        if (url.searchParams.get('apikey') !== 'nzb-key')
          return xml('<error code="100" description="Incorrect user credentials" />')
        if (url.searchParams.get('t') === 'caps') return xml(NEWZNAB_CAPS)
        searched.push(url.searchParams)
        return xml(nzb)
      }
      if (url.pathname === '/torrents/api') return xml(url.searchParams.get('t') === 'caps' ? NEWZNAB_CAPS : torrent)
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
  await addIndexer(api, rig, { kind: 'torznab', description: 'Music Torznab', endpoint: `${origin}/music` })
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
  await expect(serves('Music Torznab')).toHaveText(['Albums', 'Songs'])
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

test('a Newznab indexer is added with its key, and its Usenet releases are listed without a download [spec: indexing/indexers/usenet-found-by-hand]', async ({
  page,
  stack,
  rig,
}, testInfo) => {
  await ensurePro(page, stack.cloud)
  const services = usenetServices(stack.outside.port)
  rig.defer(stack.outside.lend(services.handle))
  const api = page.request
  await addIndexer(api, rig, { kind: 'torznab', description: 'Torrents', endpoint: `${services.origin}/torrents` })

  await page.goto('/admin/indexers')
  await page.getByRole('button', { name: 'Add indexer' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add indexer' })
  await dialog.getByRole('combobox').click()
  await page.getByRole('option', { name: 'Newznab' }).click()
  await dialog.getByLabel('Endpoint').fill(`${services.origin}/usenet`)
  await dialog.getByLabel('API Key').fill('nzb-key')
  await dialog.getByRole('button', { name: 'Add indexer' }).click()
  const card = page.getByRole('region', { name: 'Newznab' })
  await expect(card).toBeVisible()
  const created = (await (await api.get('/api/indexers')).json()) as { items: { id: string; kind: string }[] }
  const usenet = created.items.find((item) => item.kind === 'newznab')!
  rig.defer(() => api.delete(`/api/indexers/${usenet.id}`))
  await card.getByRole('button', { name: 'Check the connection of Newznab' }).click()
  await expect
    .poll(
      async () =>
        ((await (await api.get(`/api/indexers/${usenet.id}`)).json()) as { healthStatus: string }).healthStatus,
    )
    .toBe('online')
  await page.screenshot({ path: testInfo.outputPath('newznab-added.png'), fullPage: true })

  await page.goto(`/books/${BOOK_ID}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Search releases · Ebook' }).click()
  const results = page.getByRole('dialog')
  await results.getByRole('tab', { name: /^All/ }).click()
  const row = results.locator('[data-slot="card"]').filter({ hasText: 'Frank Herbert - Dune (1965) EPUB' })
  await expect(row.getByText('57 grabs')).toBeVisible()
  await expect(row.getByText('alt.binaries.e-book')).toBeVisible()
  await expect(row.getByText('Usenet', { exact: true })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Usenet releases cannot be downloaded yet' })).toBeDisabled()
  await expect(
    results.locator('[data-slot="card"]').filter({ hasText: 'Frank Herbert - Dune (1965) AZW3' }).getByRole('button'),
  ).toBeEnabled()
  expect(services.searched.at(-1)?.get('extended')).toBe('1')
  await page.screenshot({ path: testInfo.outputPath('usenet-release.png'), fullPage: true })
})

test('a manual search names each release by its indexer and the place it was found, and narrows by either [spec: indexing/anynab/origin-shown]', async ({
  page,
  stack,
  rig,
}, testInfo) => {
  await ensurePro(page, stack.cloud)
  const books = usenetServices(stack.outside.port)
  const magnet = (char: string) => ({ magnetUri: `magnet:?xt=urn:btih:${char.repeat(40)}`, seeders: 9 })
  rig.defer(
    stack.outside.lend((req, res) => {
      const url = new URL(req.url ?? '/', books.origin)
      const json = (body: unknown) =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      if (url.pathname === '/anynab/manifest')
        return json({
          id: 'com.example.nabmux',
          name: 'NabMux',
          apiVersions: ['2026-12-20'],
          auth: 'none',
          protocols: ['torrent'],
          searches: { ebook: ['q', 'title', 'author'] },
        })
      if (url.pathname === '/anynab/releases')
        return json({
          items: [
            {
              id: 'channel-1',
              protocol: 'torrent',
              title: 'Frank Herbert - Dune (1965) EPUB',
              kind: 'ebook',
              source: { id: 'gy', name: '光影资源分享', url: 'https://t.me/gyzyfx' },
              infoUrl: 'https://t.me/gyzyfx/42',
              torrent: magnet('e'),
            },
            {
              id: 'tracker-1',
              protocol: 'torrent',
              title: 'Frank Herbert - Dune (1965) MOBI',
              kind: 'ebook',
              source: { id: 'pt', name: 'Book Tracker' },
              torrent: magnet('f'),
            },
          ],
        })
      return books.handle(req, res)
    }),
  )
  const api = page.request
  await addIndexer(api, rig, {
    kind: 'anynab',
    description: 'NabMux',
    endpoint: `http://localhost:${stack.outside.port}/anynab`,
    options: { trusted: 'true' },
  })

  await page.goto(`/books/${BOOK_ID}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Search releases · Ebook' }).click()
  const results = page.getByRole('dialog')
  await results.getByRole('tab', { name: /^All/ }).click()
  const fromChannel = results.locator('[data-slot="card"]').filter({ hasText: 'Frank Herbert - Dune (1965) EPUB' })
  await expect(fromChannel.getByRole('link', { name: 'NabMux · 光影资源分享' })).toHaveAttribute(
    'href',
    'https://t.me/gyzyfx/42',
  )
  await expect(fromChannel.getByRole('link')).toHaveCount(1)
  const fromTracker = results.locator('[data-slot="card"]').filter({ hasText: 'Frank Herbert - Dune (1965) MOBI' })
  await expect(fromTracker.getByText('NabMux · Book Tracker')).toBeVisible()
  await expect(fromTracker.getByRole('link')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('origin-shown.png'), fullPage: true })

  await results.getByRole('combobox', { name: 'All sources' }).click()
  await expect(page.getByRole('option')).toHaveText([
    'All sources',
    'NabMux (2)',
    'Book Tracker (1)',
    '光影资源分享 (1)',
  ])
  await page.getByRole('option', { name: 'Book Tracker (1)' }).click()
  await expect(fromTracker).toBeVisible()
  await expect(fromChannel).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('origin-filtered.png'), fullPage: true })
})
