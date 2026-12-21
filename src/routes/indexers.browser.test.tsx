import { HttpResponse, http } from 'msw'
import { afterEach, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { worker } from '@/test/msw-browser'
import { renderRoutes } from '@/test/render-routes'

const ADDON_URL = 'https://addon.example/anynab'

const manifest = {
  id: 'com.example.region',
  name: 'Region Addon',
  version: '1.0.0',
  description: null,
  homepage: null,
  auth: 'none',
  config: [
    {
      key: 'region',
      label: 'Region',
      type: 'select',
      required: false,
      secret: false,
      options: [
        { value: 'eu', label: 'Europe' },
        { value: 'us', label: 'United States' },
      ],
    },
  ],
  serves: ['movie'],
  protocols: ['torrent'],
  duplicateOf: null,
}

function serveIndexing() {
  worker.use(
    http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
    http.get('/api/indexer-activity', () => HttpResponse.json({ items: [] })),
    http.get('/api/edition', () => HttpResponse.json({ edition: 'community', usage: [] })),
    http.get('/api/indexers/addon-manifest', () => HttpResponse.json(manifest)),
  )
}

async function openAddonForm() {
  serveIndexing()
  renderRoutes(worker, '/admin/indexers')
  await page.getByRole('button', { name: 'Add indexer' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add indexer' })
  await dialog.getByRole('combobox').click()
  await page.getByRole('option', { name: 'Anynab' }).click()
  await dialog.getByLabelText('Addon URL').fill(ADDON_URL)
  await expect.element(dialog.getByRole('combobox', { name: 'Region' })).toBeVisible()
  return dialog
}

async function expectRegionFillsField() {
  const dialog = await openAddonForm()
  const trigger = dialog.getByRole('combobox', { name: 'Region' }).element()
  const field = trigger.parentElement
  if (!(field instanceof HTMLElement)) throw new Error('Expected the Region field wrapper.')
  expect(trigger.getBoundingClientRect().width).toBeCloseTo(field.getBoundingClientRect().width, 0)
  expect(trigger).toHaveTextContent('Choose')
  expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth)

  await dialog.getByRole('combobox', { name: 'Region' }).click()
  await page.getByRole('option', { name: 'United States' }).click()
  await expect.element(dialog.getByRole('combobox', { name: 'Region' })).toHaveTextContent('United States')
  expect(trigger.getBoundingClientRect().width).toBeCloseTo(field.getBoundingClientRect().width, 0)
  expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth)
}

afterEach(async () => {
  await page.viewport(1280, 720)
})

test('an addon select fills its field whether empty or chosen at desktop width [spec: indexing/anynab/setting-select-width]', async () => {
  await page.viewport(1280, 720)
  await expectRegionFillsField()
})

test('an addon select fills its field whether empty or chosen at phone width [spec: indexing/anynab/setting-select-width]', async () => {
  await page.viewport(390, 844)
  await expectRegionFillsField()
})
