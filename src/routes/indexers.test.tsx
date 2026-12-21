import { DEFAULT_FULFILMENT_RULES, type FulfilmentRules } from '@shared/fulfilment-rules'
import { DEFAULT_KNABEN_ENDPOINT, type IndexerActivity, type IndexerSummary } from '@shared/types/acquisition'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { editionSummary } from '@/test/edition'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const knabenId = 'knaben-1'

async function chooseOption(combobox: HTMLElement, name: string) {
  fireEvent.click(combobox)
  const option = await screen.findByRole('option', { name })
  fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 })
  fireEvent.click(option, { detail: 1 })
}

const knabenFixture: IndexerSummary = {
  id: knabenId,
  description: 'Knaben public torrent search',
  kind: 'knaben',
  endpoint: DEFAULT_KNABEN_ENDPOINT,
  enabled: true,
  builtIn: false,
  healthStatus: 'online',
  healthMessage: null,
  healthCheckedAt: null,
  priority: 1,
  serves: ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook'],
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
}

const prowlarr: IndexerSummary = {
  ...knabenFixture,
  id: 'prowlarr-1',
  description: 'Private trackers',
  kind: 'prowlarr',
  endpoint: 'http://nas.local:9696',
  healthStatus: 'offline',
  priority: 2,
  serves: null,
}

function activity(): IndexerActivity[] {
  const now = Date.now()
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()
  return [
    {
      indexerId: knabenId,
      checks: [
        { checkedAt: at(70), ok: true, latencyMs: 300, message: null },
        { checkedAt: at(10), ok: true, latencyMs: 340, message: null },
      ],
      averageLatencyMs: 320,
      failingSince: null,
      requestsFoundThisWeek: 26,
      averageResults: 4.2,
    },
    {
      indexerId: 'prowlarr-1',
      checks: [
        { checkedAt: at(100), ok: true, latencyMs: 200, message: null },
        { checkedAt: at(40), ok: false, latencyMs: 10, message: 'connect ECONNREFUSED 192.168.1.20:9696' },
        { checkedAt: at(10), ok: false, latencyMs: 10, message: 'connect ECONNREFUSED 192.168.1.20:9696' },
      ],
      averageLatencyMs: 200,
      failingSince: at(40),
      requestsFoundThisWeek: 5,
      averageResults: 11.8,
    },
  ]
}

function serveIndexing() {
  let rules: FulfilmentRules = structuredClone(DEFAULT_FULFILMENT_RULES)
  const saved: FulfilmentRules[] = []
  server.use(
    http.get('/api/indexers', () => HttpResponse.json({ items: [knabenFixture, prowlarr] })),
    http.get('/api/indexer-activity', () => HttpResponse.json({ items: activity() })),
    http.get('/api/fulfilment-rules', () => HttpResponse.json(rules)),
    http.put('/api/fulfilment-rules', async ({ request }) => {
      rules = (await request.json()) as FulfilmentRules
      saved.push(rules)
      return HttpResponse.json(rules)
    }),
    http.get('/api/catalog/items', () =>
      HttpResponse.json({
        items: [
          {
            id: 1003596,
            kind: 'movie',
            title: 'Avengers: Doomsday',
            originalTitle: 'Avengers: Doomsday',
            overview: '',
            posterUrl: null,
            backdropUrl: null,
            releaseYear: '2026',
            rating: null,
            genres: [],
          },
        ],
      }),
    ),
  )
  return { saved }
}

describe('Indexing', () => {
  it.each([
    ['Knaben', 'knaben', DEFAULT_KNABEN_ENDPOINT],
    ['YTS', 'yts', 'https://movies-api.accel.li'],
    ['TorrentsCSV', 'torrentscsv', 'https://torrents-csv.com'],
    ['SubsPlease', 'subsplease', 'https://subsplease.org'],
    ['Torznab', 'torznab', 'http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab/'],
  ] as const)('prefills the %s address and waits for submit [spec: indexing/indexers/knaben-form]', async (name, kind, endpoint) => {
    serveIndexing()
    let items: IndexerSummary[] = []
    let submitted: unknown
    server.use(
      http.get('/api/edition', () => HttpResponse.json({ edition: 'community', usage: [] })),
      http.get('/api/library/music/favorites', () => new HttpResponse(null, { status: 404 })),
      http.get('/api/indexers', () => HttpResponse.json({ items })),
      http.post('/api/indexers', async ({ request }) => {
        submitted = await request.json()
        items = [{ ...knabenFixture, kind, endpoint }]
        return HttpResponse.json(knabenFixture, { status: 201 })
      }),
    )
    renderApp('/admin/indexers')

    expect(await screen.findByText('No indexers yet')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add indexer' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add indexer' })
    fireEvent.click(within(dialog).getByRole('combobox'))
    const option = await screen.findByRole('option', { name })
    if (kind === 'torznab') {
      expect(screen.getAllByRole('option').map((entry) => entry.textContent?.trim())).toEqual([
        'Knaben',
        'YTS',
        'TorrentsCSV',
        'SubsPlease',
        'Prowlarr',
        'Torznab',
        'Newznab',
        'Anynab',
      ])
    }
    fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 })
    fireEvent.click(option, { detail: 1 })
    await waitFor(() => expect(within(dialog).getByLabelText('Endpoint')).toHaveValue(endpoint))
    const credentials = kind === 'torznab' ? { apiKey: 'test-key' } : {}
    if (credentials.apiKey) {
      fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: credentials.apiKey } })
    }
    expect(submitted).toBeUndefined()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add indexer' }))

    const indexer = await screen.findByRole('region', { name })
    expect(within(indexer).queryByText('Built-in')).toBeNull()
    expect(submitted).toMatchObject({ kind, endpoint, enabled: true, credentials })
    expect(submitted).not.toHaveProperty('priority')
  })

  it("asks for a Newznab indexer's address and API key, filling in no address [spec: indexing/indexers/newznab-form]", async () => {
    serveIndexing()
    let submitted: unknown
    server.use(
      http.get('/api/edition', () => HttpResponse.json({ edition: 'community', usage: [] })),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.post('/api/indexers', async ({ request }) => {
        submitted = await request.json()
        return HttpResponse.json({ ...knabenFixture, kind: 'newznab' }, { status: 201 })
      }),
    )
    renderApp('/admin/indexers')

    fireEvent.click(await screen.findByRole('button', { name: 'Add indexer' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add indexer' })
    fireEvent.click(within(dialog).getByRole('combobox'))
    const option = await screen.findByRole('option', { name: 'Newznab' })
    fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 })
    fireEvent.click(option, { detail: 1 })
    const endpoint = within(dialog).getByLabelText('Endpoint')
    await waitFor(() => expect(endpoint).toHaveValue(''))
    expect(endpoint).toHaveAttribute('placeholder', 'https://indexer.example.com/api')
    fireEvent.change(endpoint, { target: { value: 'https://nzb.example.com' } })
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'nzb-key' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add indexer' }))

    await waitFor(() =>
      expect(submitted).toMatchObject({
        kind: 'newznab',
        endpoint: 'https://nzb.example.com',
        credentials: { apiKey: 'nzb-key' },
      }),
    )
  })

  it('shows the addon and asks for exactly its settings, a secret one masked [spec: indexing/anynab/addon-form]', async () => {
    serveIndexing()
    const url = 'https://addon.example/anynab'
    let submitted: unknown
    server.use(
      http.get('/api/edition', () => HttpResponse.json({ edition: 'community', usage: [] })),
      http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
      http.get('/api/indexers/addon-manifest', ({ request }) => {
        const asked = new URL(request.url).searchParams.get('url')
        if (asked !== url) {
          return HttpResponse.json(
            { type: 'x/problems/indexer-refused', detail: 'The addon URL did not answer with an Anynab manifest.' },
            { status: 422 },
          )
        }
        return HttpResponse.json({
          id: 'com.example.addon',
          name: 'Example Addon',
          version: '1.2.0',
          description: 'Films and music',
          homepage: null,
          auth: 'bearer',
          config: [
            { key: 'cookie', label: 'Site cookie', type: 'string', required: true, secret: true, options: [] },
            { key: 'mirror', label: 'Mirror', type: 'string', required: false, secret: false, options: [] },
          ],
          serves: ['movie'],
          protocols: ['torrent'],
          duplicateOf: { id: 'other', name: 'Films' },
        })
      }),
      http.post('/api/indexers', async ({ request }) => {
        submitted = await request.json()
        return HttpResponse.json({ ...knabenFixture, kind: 'anynab' }, { status: 201 })
      }),
    )
    renderApp('/admin/indexers')

    fireEvent.click(await screen.findByRole('button', { name: 'Add indexer' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add indexer' })
    await chooseOption(within(dialog).getByRole('combobox'), 'Anynab')
    const address = await within(dialog).findByLabelText('Addon URL')
    const submit = within(dialog).getByRole('button', { name: 'Add indexer' })

    fireEvent.change(address, { target: { value: 'https://not-an-addon.example' } })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The addon URL did not answer with an Anynab manifest.',
    )
    expect(submit).toBeDisabled()

    fireEvent.change(address, { target: { value: url } })
    const addon = await within(dialog).findByRole('region', { name: 'Addon' })
    expect(addon).toHaveTextContent('Example Addon')
    expect(within(addon).getByRole('status')).toHaveTextContent('This addon is already added as Films.')
    const cookie = within(dialog).getByLabelText('Site cookie')
    expect(cookie).toHaveAttribute('type', 'password')
    expect(
      within(dialog)
        .getAllByLabelText(/Site cookie|Mirror|API Key/)
        .map((field) => field.getAttribute('aria-label')),
    ).toEqual(['Site cookie', 'Mirror', 'API Key'])
    fireEvent.change(cookie, { target: { value: 'c00kie' } })
    fireEvent.change(within(dialog).getByLabelText('Mirror'), { target: { value: 'eu' } })
    fireEvent.change(within(dialog).getByLabelText('API Key'), { target: { value: 'key-1' } })
    await waitFor(() => expect(submit).toBeEnabled())
    fireEvent.click(submit)

    await waitFor(() =>
      expect(submitted).toEqual({
        description: 'Example Addon',
        kind: 'anynab',
        endpoint: url,
        enabled: true,
        credentials: { apiKey: 'key-1', 'config.cookie': 'c00kie' },
        options: { trusted: 'false', 'config.mirror': 'eu' },
      }),
    )
  })

  it('keeps the address and API key when editing a Jackett indexer as Torznab [spec: indexing/indexers/torznab-form]', async () => {
    serveIndexing()
    const endpoint = 'https://jackett.test/api/v2.0/indexers/tag:movies/results/torznab/'
    const existing: IndexerSummary = { ...knabenFixture, id: 'jackett-1', kind: 'jackett', endpoint }
    const credentials = { apiKey: 'existing-key' }
    let submitted: unknown
    server.use(
      http.get('/api/indexers', () => HttpResponse.json({ items: [existing] })),
      http.get('/api/indexers/jackett-1', () => HttpResponse.json({ ...existing, credentials, options: {} })),
      http.patch('/api/indexers/jackett-1', async ({ request }) => {
        submitted = await request.json()
        return HttpResponse.json({ ...existing, kind: 'torznab' })
      }),
    )
    renderApp('/admin/indexers')

    const indexer = await screen.findByRole('region', { name: 'Torznab' })
    fireEvent.click(within(indexer).getByRole('button', { name: /edit.*Torznab/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit indexer' })
    expect(await within(dialog).findByDisplayValue('Torznab')).toBeDisabled()
    expect(within(dialog).getByLabelText('Endpoint')).toHaveValue(endpoint)
    expect(within(dialog).getByLabelText('API Key')).toHaveValue(credentials.apiKey)
    expect(within(dialog).queryByRole('spinbutton')).toBeNull()
    expect(within(dialog).queryByRole('checkbox')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(submitted).toMatchObject({ kind: 'torznab', endpoint, credentials }))
    expect(submitted).not.toHaveProperty('priority')
  })

  it('shows each indexer with its health history and weekly stats [spec: indexing/indexers/indexer-health]', async () => {
    serveIndexing()
    renderApp('/admin/indexers')

    const knaben = await screen.findByRole('region', { name: 'Knaben' })
    expect(await within(knaben).findByText('Healthy · 320 ms average')).toBeInTheDocument()
    expect(within(knaben).getByRole('img', { name: 'Last 24 hours: 2 healthy, 0 failed' })).toBeInTheDocument()
    expect(within(knaben).getByText('26')).toBeInTheDocument()
    expect(within(knaben).getByText('4.2')).toBeInTheDocument()
    expect(within(knaben).queryByText('Priority 1')).toBeNull()
    expect(within(knaben).queryByText('Searched first')).toBeNull()
    expect(within(knaben).queryByText('Films & Series · Music · Books')).toBeNull()

    const failing = screen.getByRole('region', { name: 'Prowlarr' })
    expect(within(failing).getByText(/^Failing · since/)).toBeInTheDocument()
    expect(within(failing).getByText('Last: connect ECONNREFUSED 192.168.1.20:9696')).toBeInTheDocument()
    expect(within(failing).getByRole('img', { name: 'Last 24 hours: 1 healthy, 2 failed' })).toBeInTheDocument()
    expect(within(failing).queryByText('Priority 2')).toBeNull()
    expect(within(failing).queryByText('Films & Series')).toBeNull()
  })

  it('shows what each indexer serves, and says so when that could not be read [spec: indexing/indexers/capabilities-shown]', async () => {
    serveIndexing()
    renderApp('/admin/indexers')

    const knaben = await screen.findByRole('region', { name: 'Knaben' })
    const serves = within(knaben).getByRole('list', { name: 'Serves' })
    expect(
      within(serves)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Films', 'Series', 'Albums', 'Songs', 'Ebooks', 'Audiobooks'])
    const failing = screen.getByRole('region', { name: 'Prowlarr' })
    expect(within(failing).queryByRole('list', { name: 'Serves' })).toBeNull()
    expect(within(failing).getByText("Couldn't read what it serves")).toBeInTheDocument()
  })

  it('toggles an indexer off from its row', async () => {
    serveIndexing()
    let patchedEnabled: boolean | undefined
    server.use(
      http.patch(`/api/indexers/${knabenId}`, async ({ request }) => {
        const body = (await request.json()) as { enabled?: boolean }
        patchedEnabled = body.enabled
        return HttpResponse.json({ ...knabenFixture, enabled: Boolean(body.enabled) })
      }),
    )
    renderApp('/admin/indexers')
    const knaben = await screen.findByRole('region', { name: 'Knaben' })
    fireEvent.click(within(knaben).getByRole('switch'))
    await waitFor(() => expect(patchedEnabled).toBe(false))
    await waitFor(() => expect(within(knaben).getByRole('switch')).not.toBeChecked())
  })

  it('explains a second indexer as Pro instead of printing the refusal [spec: editions/pro-required-dialog]', async () => {
    serveIndexing()
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      http.get('/api/indexers', () => HttpResponse.json({ items: [knabenFixture] })),
      http.post('/api/indexers', () =>
        HttpResponse.json(
          {
            type: 'https://app.test/problems/pro-required',
            title: 'A higher edition is required',
            status: 403,
            detail: 'This edition allows 1 indexer; Pro allows more.',
            limit: 'indexers',
            max: 1,
            edition: 'pro',
          },
          { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    renderApp('/admin/indexers')

    const header = (await screen.findByRole('heading', { level: 1, name: 'Indexing' })).closest('header')
    if (!header) throw new Error('Expected the indexing page header.')
    fireEvent.click(within(header).getByRole('button', { name: 'Add indexer' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add indexer' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add indexer' }))

    const pro = await screen.findByRole('dialog', { name: 'Indexer limit reached' })
    expect(within(pro).getByText(/This edition allows no more indexers/u)).toBeInTheDocument()
    expect(screen.queryByText(/Pro allows more/u)).not.toBeInTheDocument()
  })

  it('opens a connection-only form from the header primary action [spec: indexing/indexers/automatic-form]', async () => {
    serveIndexing()
    renderApp('/admin/indexers')

    const header = (await screen.findByRole('heading', { level: 1, name: 'Indexing' })).closest('header')
    if (!header) throw new Error('Expected the indexing page header.')
    fireEvent.click(within(header).getByRole('button', { name: 'Add indexer' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Add indexer' })).toBeInTheDocument()
    expect(within(dialog).getByRole('combobox')).toHaveTextContent('Knaben')
    expect(within(dialog).getByLabelText('Endpoint')).toHaveValue(DEFAULT_KNABEN_ENDPOINT)
    expect(within(dialog).getByRole('switch', { name: 'Enable indexer' })).toBeChecked()
    expect(within(dialog).queryByRole('spinbutton')).toBeNull()
    expect(within(dialog).queryByRole('checkbox')).toBeNull()
    expect(within(dialog).queryByText('Priority')).toBeNull()
    expect(within(dialog).queryByText('Used for')).toBeNull()
  })

  it('shows only one add button in the top bar and no duplicate Indexers heading below it', async () => {
    serveIndexing()
    renderApp('/admin/indexers')

    await screen.findByRole('region', { name: 'Knaben' })
    const header = screen.getByRole('heading', { level: 1, name: 'Indexing' }).closest('header')
    if (!header) throw new Error('Expected the indexing page header.')

    const addButtons = screen.getAllByRole('button', { name: 'Add indexer' })
    expect(addButtons).toHaveLength(1)
    expect(header).toContainElement(addButtons[0])
    expect(screen.queryByRole('heading', { level: 3, name: /Indexers/ })).toBeNull()
  })

  it('keeps retrying and upgrading shared, with a ceiling for each kind [spec: indexing/rules/rules-shared-and-per-kind]', async () => {
    const { saved } = serveIndexing()
    renderApp('/admin/indexers?tab=rules')

    expect(await screen.findByRole('combobox', { name: 'Search again' })).toHaveTextContent('every day')
    expect(screen.getAllByRole('switch', { name: 'Upgrades' })).toHaveLength(1)
    for (const name of ['Upgrade ceiling', 'Music ceiling', 'Ebook ceiling', 'Audiobook ceiling']) {
      expect(screen.getByRole('combobox', { name })).toBeDisabled()
    }

    await chooseOption(screen.getAllByRole('combobox', { name: 'Fewest seeders' })[0] as HTMLElement, '10')
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0] as HTMLElement)

    await waitFor(() =>
      expect(saved.at(-1)?.automation.upgradeCeiling).toEqual({
        video: '2160p-hdr',
        music: 'flac',
        ebook: 'epub',
        audiobook: 'm4b',
      }),
    )
  })

  it('keeps a rule change only when the administrator saves it [spec: indexing/rules/rules-save]', async () => {
    const { saved } = serveIndexing()
    renderApp('/admin/indexers?tab=rules')

    const sizeSelect = () => screen.getByRole('combobox', { name: 'Largest episode' })
    await screen.findByRole('combobox', { name: 'Largest episode' })
    expect(sizeSelect()).toHaveTextContent('8 GB')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

    await chooseOption(sizeSelect(), '15 GB')
    expect(await screen.findByText('Unsaved changes')).toBeInTheDocument()
    expect(saved).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(sizeSelect()).toHaveTextContent('8 GB')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

    await chooseOption(sizeSelect(), '15 GB')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved.at(-1)?.video).toMatchObject({ maxSizeGb: 15 }))
  })
})
