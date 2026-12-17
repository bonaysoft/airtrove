import type { DownloaderSummary } from '../shared/types/acquisition'
import type { StorageScan } from '../shared/types/library'
import { fixtures } from './fixtures'
import { expect, read, records, test } from './support'

test('7 · At least one download node is online', async ({ page }) => {
  const { items } = await read<{ items: DownloaderSummary[] }>(
    page.request.get('/api/downloaders'),
    'List download nodes',
  )
  expect(
    items.some(({ enabled, node, healthStatus }) => enabled && node && healthStatus === 'online'),
    `Expected an enabled online node. Observed ${items.map(({ node, healthStatus }) => `${node?.nodeName ?? 'unjoined'}: ${healthStatus}`).join(', ') || 'none'}`,
  ).toBe(true)
})

test('8 · Latest storage scan completed on each storage', async ({ page }) => {
  const { items: storages } = await read<{ items: Array<{ id: string; name: string }> }>(
    page.request.get('/api/storages'),
    'List storages',
  )
  expect(storages.length, 'The instance has at least one storage').toBeGreaterThan(0)
  const latest = new Map<string, StorageScan>()
  for await (const scan of records<StorageScan>(page.request, '/api/storage-scans')) {
    if (!latest.has(scan.storageId)) latest.set(scan.storageId, scan)
    if (storages.every(({ id }) => latest.has(id))) break
  }
  for (const storage of storages) {
    const scan = latest.get(storage.id)
    expect
      .soft(
        scan?.status,
        `${storage.name} latest scan ${scan?.id ?? 'missing'}${scan?.lastError ? ` (${scan.lastError})` : ''}`,
      )
      .toBe('completed')
  }
})

test('9 · Request, download, archive and play a public-domain film', async ({ page }) => {
  test.setTimeout(8 * 60_000)
  const api = page.request
  const fixture = fixtures.acquisition
  await test.step('Search', async () => {
    const releases = await read<{ items: Array<{ title: string }> }>(
      api.get('/api/torrents', {
        params: { q: fixture.query, mediaKey: `tmdb:movie:${fixture.tmdbId}` },
        timeout: 65_000,
      }),
      `Search stage for ${fixture.title}`,
    )
    expect(
      releases.items.some(({ title }) => /trip[.\s]+to[.\s]+the[.\s]+moon/iu.test(title)),
      'Search returned a release of the short',
    ).toBe(true)
  })

  // workaround: https://github.com/bonaysoft/airtrove/issues/740
  // workaround: https://github.com/bonaysoft/airtrove/issues/741
  throw new Error(
    'Archive cleanup preflight blocked the download: Airtrove cannot remove a completed request and its archived storage object through the app API.',
  )
})
