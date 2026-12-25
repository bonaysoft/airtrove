import { DEFAULT_KNABEN_ENDPOINT } from '@shared/types/acquisition'
import type { OnboardingStatus } from '@shared/types/views'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

function onboardingStatus(overrides: Partial<OnboardingStatus> = {}): OnboardingStatus {
  return {
    required: true,
    steps: {
      downloader: { done: false, hosted: false, selfHostedCount: 0 },
      indexer: { done: false, count: 0 },
      storage: { done: false, count: 0, healthyCount: 0 },
    },
    ...overrides,
  }
}

async function chooseOption(combobox: HTMLElement, name: string) {
  fireEvent.click(combobox)
  const option = await screen.findByRole('option', { name })
  fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 })
  fireEvent.click(option, { detail: 1 })
}

function steps(done: { indexer?: boolean; storage?: boolean; downloader?: boolean }) {
  return {
    downloader: { done: Boolean(done.downloader), hosted: Boolean(done.downloader), selfHostedCount: 0 },
    indexer: { done: Boolean(done.indexer), count: done.indexer ? 1 : 0 },
    storage: { done: Boolean(done.storage), count: done.storage ? 1 : 0, healthyCount: done.storage ? 1 : 0 },
  }
}

const INDEXER = {
  id: 'indexer-1',
  description: null,
  kind: 'knaben',
  endpoint: 'https://api.knaben.ai/v1',
  enabled: true,
  builtIn: false,
  priority: 1,
  serves: ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook'],
  healthStatus: 'unknown',
  healthMessage: null,
  healthCheckedAt: null,
  createdAt: '2026-12-08T10:00:00.000Z',
  updatedAt: '2026-12-08T10:00:00.000Z',
}

const STORAGE = {
  id: 'storage-1',
  name: 'Cloudflare R2',
  kind: 's3',
  endpoint: 'https://acct.r2.cloudflarestorage.com',
  bucket: 'media',
  region: 'auto',
  prefix: null,
  capacityBytes: null,
  forcePathStyle: true,
  credentialsConfigured: true,
  healthStatus: 'offline',
  healthMessage: 'Connection refused.',
  healthCheckedAt: 1_766_000_000_000,
  isDefault: true,
  isEnabled: true,
  createdAt: 1_766_000_000_000,
  updatedAt: 1_766_000_000_000,
}

function editionResponse() {
  return HttpResponse.json({
    edition: 'community',
    editionName: null,
    features: [],
    upgrades: [],
    usage: [],
    account: null,
    manageUrl: null,
    proPurchaseUrl: null,
    hostedPurchaseUrl: null,
    license: null,
    hostedDownload: {
      period: '2026-12',
      resetsAt: '2027-01-01T00:00:00Z',
      downloadedBytes: 0,
      uploadedBytes: 0,
      usedBytes: 0,
      available: false,
      allowanceBytes: null,
      refusal: null,
      failure: null,
    },
  })
}

describe('OnboardingPage', () => {
  it('offers official hosted download via cloud account first and lets the admin switch to self-hosted [spec: instance/onboarding-downloader-prefers-hosted]', async () => {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true, storage: true }) })),
      ),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    const hostedButton = await screen.findByRole('button', { name: /Official hosted downloader/i })
    const selfHostedButton = screen.getByRole('button', { name: /Self-hosted downloader/i })
    expect(hostedButton).toHaveAttribute('aria-pressed', 'true')
    expect(selfHostedButton).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Connect cloud account' })).toBeVisible()

    fireEvent.click(selfHostedButton)
    expect(selfHostedButton).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Add node' })).toBeVisible()
  })

  it('says what connecting an account sends to the hash cache and where to turn it off [spec: downloads/hash-cache/reporting/onboarding-says-so]', async () => {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true, storage: true }) })),
      ),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )
    renderApp('/onboarding', { role: 'admin' })

    expect(await screen.findByText('Connecting joins the hash cache')).toBeVisible()
    expect(screen.getByText(/can often be saved to your drive instantly/u)).toBeVisible()
    expect(screen.getByText(/your nodes share the hashes and torrent details/u)).toBeVisible()
    expect(screen.getByText(/Turn it off any time under Admin › Site/u)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /Self-hosted downloader/i }))
    expect(screen.queryByText('Connecting joins the hash cache')).not.toBeInTheDocument()
  })

  it('lets the admin leave the downloader for later and says what waits for it [spec: instance/onboarding-downloader-optional]', async () => {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json(onboardingStatus({ required: false, steps: steps({ indexer: true, storage: true }) })),
      ),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    expect(await screen.findByRole('heading', { name: 'Choose a downloader' })).toBeVisible()
    expect(screen.getByRole('button', { name: /Downloader\s*Optional/ })).toBeVisible()
    expect(screen.getByText(/scan and play what your drive holds/)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Set up later' }))

    expect(await screen.findByText('Your instance is ready')).toBeVisible()
    expect(screen.getByText(/wait for a downloader, which you can add any time under Admin › Downloads/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Airtrove' })).toHaveAttribute('href', '/')
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Indexer', 'Storage'])
  })

  it('walks only the indexer, storage, and downloader steps [spec: instance/onboarding-steps-in-order]', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus())),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    const steps = await screen.findAllByRole('listitem')
    const labels = steps.map((item) => item.textContent)
    expect(labels.some((label) => label?.includes('Downloader'))).toBe(true)
    expect(labels.some((label) => label?.includes('Storage'))).toBe(true)
    expect(labels.some((label) => label?.includes('Metadata'))).toBe(false)
    expect(labels.some((label) => label?.includes('Members'))).toBe(false)
    expect(screen.getByText('Step 1 of 3')).toBeVisible()
  })

  it('shows the ready panel once all three steps are done', async () => {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json(
          onboardingStatus({ required: false, steps: steps({ indexer: true, storage: true, downloader: true }) }),
        ),
      ),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.get('/api/storages', () => HttpResponse.json({ items: [] })),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    expect(await screen.findByText('Your instance is ready')).toBeVisible()
    expect(screen.getByRole('link', { name: /Request your first title/ })).toHaveAttribute('href', '/films/discover')
    expect(screen.queryByText('Step 1 of 3')).not.toBeInTheDocument()
  })

  it('resumes at the first step that is not done yet', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true }) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    expect(await screen.findByRole('heading', { name: 'Add a storage' })).toBeVisible()
    expect(screen.getByText('Step 2 of 3')).toBeVisible()
  })

  it('locks the steps after the one being configured [spec: instance/onboarding-steps-in-order]', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus())),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    expect(await screen.findByRole('heading', { name: 'Add an indexer' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Indexer' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Storage' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^Downloader/ })).toBeDisabled()
  })

  it('opens a step once every step before it is done', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true }) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding', { role: 'admin' })

    expect(await screen.findByRole('heading', { name: 'Add a storage' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Indexer' })).toBeEnabled()
    expect(screen.getByRole('button', { name: /^Downloader/ })).toBeDisabled()
  })

  it('clamps a link to a later step back to the last open one', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus())),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding?step=downloader', { role: 'admin' })

    expect(await screen.findByRole('heading', { name: 'Add an indexer' })).toBeVisible()
    expect(screen.getByText('Step 1 of 3')).toBeVisible()
  })

  it('lists the indexers and storages already added [spec: instance/onboarding-shows-what-is-configured]', async () => {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true, storage: true }) })),
      ),
      http.get('/api/edition', editionResponse),
      http.get('/api/indexers', () => HttpResponse.json({ items: [INDEXER] })),
      http.get('/api/storages', () => HttpResponse.json({ items: [STORAGE] })),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding?step=indexer', { role: 'admin' })

    expect(await screen.findByText('Knaben')).toBeVisible()
    expect(screen.getByText('https://api.knaben.ai/v1')).toBeVisible()
    expect(screen.getByText('Not checked')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Storage' }))

    expect(await screen.findByText('Cloudflare R2')).toBeVisible()
    expect(screen.getByText('S3-compatible · media · acct.r2.cloudflarestorage.com')).toBeVisible()
    expect(screen.getByText('Unhealthy')).toBeVisible()
  })

  it('re-checks a configured indexer in place [spec: instance/onboarding-rechecks-health]', async () => {
    let probed = false
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true }) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/indexers', () =>
        HttpResponse.json({
          items: probed ? [{ ...INDEXER, healthStatus: 'online' }] : [INDEXER],
        }),
      ),
      http.get('/api/indexers/indexer-1/health', () => {
        probed = true
        return HttpResponse.json({ status: 'online', message: null, checkedAt: '2026-12-08T12:00:00.000Z' })
      }),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding?step=indexer', { role: 'admin' })

    expect(await screen.findByText('Not checked')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText('Healthy')).toBeVisible()
  })

  it('adds a connection without overriding search defaults [spec: indexing/indexers/automatic-form]', async () => {
    let submitted: unknown
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({}) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.post('/api/indexers', async ({ request }) => {
        submitted = await request.json()
        return HttpResponse.json(INDEXER, { status: 201 })
      }),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )
    renderApp('/onboarding?step=indexer', { role: 'admin' })
    fireEvent.click(await screen.findByRole('button', { name: 'Add indexer' }))
    expect(await screen.findByText('Indexer added')).toBeVisible()
    expect(submitted).toEqual({
      kind: 'knaben',
      endpoint: DEFAULT_KNABEN_ENDPOINT,
      credentials: {},
      options: {},
      enabled: true,
    })
  })

  it('adds an Anynab addon with the settings it declares [spec: instance/onboarding-adds-anynab]', async () => {
    const url = 'https://addon.example/anynab'
    let submitted: unknown
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({}) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.get('/api/indexer-addon-manifest', () =>
        HttpResponse.json({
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
        }),
      ),
      http.post('/api/indexers', async ({ request }) => {
        submitted = await request.json()
        return HttpResponse.json({ ...INDEXER, kind: 'anynab', endpoint: url }, { status: 201 })
      }),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )
    renderApp('/onboarding?step=indexer', { role: 'admin' })

    await chooseOption(await screen.findByRole('combobox'), 'Anynab')
    fireEvent.change(screen.getByLabelText('Addon URL'), { target: { value: url } })
    expect(await screen.findByRole('region', { name: 'Addon' })).toHaveTextContent('Region Addon')
    await chooseOption(screen.getByRole('combobox', { name: 'Region' }), 'Europe')
    fireEvent.click(screen.getByRole('button', { name: 'Add indexer' }))

    await waitFor(() =>
      expect(submitted).toEqual({
        description: 'Region Addon',
        kind: 'anynab',
        endpoint: url,
        enabled: true,
        credentials: {},
        options: { trusted: 'false', 'config.region': 'eu' },
      }),
    )
  })

  it('adds a Newznab indexer by its address and API key [spec: instance/onboarding-adds-newznab]', async () => {
    let submitted: unknown
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({}) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.post('/api/indexers', async ({ request }) => {
        submitted = await request.json()
        return HttpResponse.json({ ...INDEXER, kind: 'newznab', endpoint: 'https://nzb.example.com' }, { status: 201 })
      }),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )
    renderApp('/onboarding?step=indexer', { role: 'admin' })

    await chooseOption(await screen.findByRole('combobox'), 'Newznab')
    const endpoint = screen.getByLabelText('Endpoint')
    await waitFor(() => expect(endpoint).toHaveValue(''))
    fireEvent.change(endpoint, { target: { value: 'https://nzb.example.com' } })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'nzb-key' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add indexer' }))

    await waitFor(() =>
      expect(submitted).toEqual({
        kind: 'newznab',
        endpoint: 'https://nzb.example.com',
        enabled: true,
        credentials: { apiKey: 'nzb-key' },
        options: {},
      }),
    )
  })

  it('explains a Pro limit instead of printing the refusal [spec: instance/onboarding-steps-in-order]', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({}) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.post('/api/indexers', () =>
        HttpResponse.json(
          {
            type: 'http://localhost/problems/pro-required',
            title: 'Airtrove Pro required',
            status: 403,
            detail: 'Community allows 1 of indexers; Pro allows more.',
            limit: 'indexers',
          },
          { status: 403 },
        ),
      ),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding?step=indexer', { role: 'admin' })

    fireEvent.click(await screen.findByRole('button', { name: 'Add indexer' }))

    expect(await screen.findByRole('heading', { name: 'Indexer limit reached' })).toBeVisible()
    expect(screen.queryByText(/Community allows 1 of indexers/)).not.toBeInTheDocument()
  })

  it('sets up CookieCloud from the storage step to add a Quark drive [spec: storages/cookiecloud-from-wizard]', async () => {
    server.use(
      http.get('/api/onboarding', () => HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true }) }))),
      http.get('/api/edition', editionResponse),
      http.get('/api/storages', () => HttpResponse.json({ items: [] })),
    )
    renderApp('/onboarding?step=storage', { role: 'admin' })

    const [add] = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(add!)
    fireEvent.click(await screen.findByRole('button', { name: /Quark Drive/u }))
    fireEvent.click(await screen.findByRole('button', { name: 'Set up CookieCloud' }))

    expect(await screen.findByRole('heading', { name: 'CookieCloud Session Sync' })).toBeVisible()
  })

  it('continues to the next step from a finished one', async () => {
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json(onboardingStatus({ steps: steps({ indexer: true, storage: true }) })),
      ),
      http.get('/api/edition', editionResponse),
      http.get('/api/downloaders', () => HttpResponse.json({ items: [] })),
    )

    renderApp('/onboarding?step=storage', { role: 'admin' })

    expect(await screen.findByText('1 storage configured (1 healthy).')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('heading', { name: 'Choose a downloader' })).toBeVisible()
  })
})
