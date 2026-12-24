import type {
  AdminDownloadTask,
  AdminDownloadTaskDetails,
  AdminDownloadTaskLive,
  AdminDownloadTaskPage,
  DownloaderJoinCode,
  DownloaderSummary,
} from '@shared/types/acquisition'
import { configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { buildNodeInstallCommand, compareVersions } from '@/features/admin/node-join'
import { queryKeys } from '@/shared/lib/query-keys'
import { editionSummary } from '@/test/edition'
import { openLive, server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

configure({ asyncUtilTimeout: 5_000 })
vi.setConfig({ testTimeout: 15_000 })

const GB = 1024 ** 3
const GIB = 1024 ** 3
const MB = 1024 ** 2
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

function downloader(overrides: Partial<DownloaderSummary>): DownloaderSummary {
  return {
    id: '11111111-1111-7111-8111-111111111111',
    description: null,
    kind: 'agent',
    supportedSourceTypes: ['magnet', 'torrent_url', 'http'],
    enabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    node: null,
    activity: { activeCount: 0, unfinishedCount: 0, downloadBps: 0, weekBytes: 0 },
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    ...overrides,
  }
}

const nas = downloader({
  id: '11111111-1111-7111-8111-111111111111',
  description: '家里的 NAS',
  node: {
    keyThumbprint: 'nas-key',
    nodeName: 'nas',
    joinedAt: '2026-11-01T00:00:00.000Z',
    agentVersion: '0.9.2',
    platform: 'linux/amd64',
    capabilities: ['magnet', 'torrent_url', 'http'],
    lastSeenAt: hoursAgo(1),
  },
  activity: { activeCount: 1, unfinishedCount: 1, downloadBps: 18.4 * MB, weekBytes: 41 * GIB },
})

const office = downloader({
  id: '33333333-3333-7333-8333-333333333333',
  description: '办公室的旧电脑',
  healthStatus: 'offline',
  node: {
    keyThumbprint: 'office-key',
    nodeName: 'office',
    joinedAt: '2026-10-01T00:00:00.000Z',
    agentVersion: '0.8.7',
    platform: 'linux/amd64',
    capabilities: ['magnet', 'torrent_url', 'http'],
    lastSeenAt: hoursAgo(72),
  },
  activity: { activeCount: 0, unfinishedCount: 2, downloadBps: 0, weekBytes: 9 * GIB },
})

const hosted = downloader({
  id: '22222222-2222-7222-8222-222222222222',
  description: 'Hosted download',
  kind: 'hosted',
  attachment: { attachmentId: 'att_1', status: 'joined' },
  activity: { activeCount: 0, unfinishedCount: 0, downloadBps: 0, weekBytes: 0 },
})

const joinCode: DownloaderJoinCode = {
  id: '01900000-0000-7000-8000-0000000000aa',
  joinCode: 'akj_new_join_code_value',
  instanceUrl: 'https://airtrove.example.com',
  expiresAt: '2026-12-01T00:00:00.000Z',
}

function task(overrides: Partial<AdminDownloadTask>): AdminDownloadTask {
  const merged = taskFields(overrides)
  if ('work' in overrides) return merged
  const { request } = merged
  return {
    ...merged,
    work: request
      ? {
          kind: request.seasonNumber === null ? 'film' : 'series',
          mediaKey: 'tmdb:movie:1',
          title: request.title,
          creators: [],
          year: request.year,
          imageUrl: request.imageUrl,
          backdropUrl: null,
          overview: null,
          seasonNumber: request.seasonNumber,
          episodeNumber: null,
        }
      : null,
  }
}

function taskFields(overrides: Partial<AdminDownloadTask>): AdminDownloadTask {
  return {
    id: 'task-run',
    status: 'running',
    stage: 'downloading',
    name: 'Oppenheimer.2023.1080p.WEB-DL.DDP5.1.H.264-FLUX',
    resourceKey: 'release-1',
    downloaderId: nas.id,
    downloaderName: '家里的 NAS',
    requester: { id: 'admin-1', name: 'saltbo' },
    request: {
      id: 'request-1',
      title: 'Oppenheimer',
      year: '2023',
      imageUrl: 'https://image.test/oppenheimer.jpg',
      seasonNumber: null,
      indexer: 'Knaben',
      grade: '1080p WEB-DL',
    },
    work: null,
    infoHash: 'b3f1c29e0a',
    totalBytes: 6.1 * GB,
    downloadedBytes: 3.8 * GB,
    storageUploadedBytes: 0,
    downloadBps: 12.1 * MB,
    storageUploadBps: 1.2 * MB,
    connections: null,
    seeders: null,
    failureCode: null,
    pausable: false,
    error: null,
    createdAt: hoursAgo(2),
    updatedAt: hoursAgo(0),
    completedAt: null,
    ...overrides,
  }
}

const running = task({})
const failed = task({
  id: 'task-fail',
  status: 'failed',
  stage: null,
  name: 'The.Zone.of.Interest.2023.720p.HDTV',
  downloaderName: '家里的 NAS',
  requester: { id: 'mum', name: '妈妈' },
  request: { ...running.request!, id: 'request-2', title: 'The Zone of Interest', grade: '720p HDTV' },
  downloadBps: 0,
  error: 'No peers for <magnet>',
})

function page(items: AdminDownloadTask[]): AdminDownloadTaskPage {
  return {
    items,
    pagination: { page: 1, pageSize: 30, totalItems: items.length, totalPages: 1 },
    counts: { all: 6, active: 2, queued: 1, completed: 2, failed: 1 },
  }
}

function serveNodes(items: DownloaderSummary[], tasks: AdminDownloadTask[] = [running]) {
  server.use(
    http.get('/api/downloaders', () => HttpResponse.json({ items })),
    http.get('/api/license', () =>
      HttpResponse.json({
        manageUrl: 'https://cloud.test/instances',
        instanceId: 'ins_1',
        services: [],
        license: { id: 'lic_1', edition: 'pro', status: 'active', entitlements: ['pro'], limits: {} },
        syncedAt: hoursAgo(1),
      }),
    ),
    http.get('/api/node-tasks', () => HttpResponse.json(page(tasks))),
  )
}

describe('Admin › Downloads › Nodes', () => {
  it('shows this month’s hosted traffic against the account’s allowance [spec: downloads/hosted/usage-shown]', async () => {
    serveNodes([hosted, nas], [])
    const hostedDownload = {
      period: '2026-12',
      resetsAt: '2027-01-01T12:00:00.000Z',
      downloadedBytes: 100 * GIB,
      uploadedBytes: 86 * GIB,
      usedBytes: 186 * GIB,
      available: true,
      allowanceBytes: 300 * GIB,
      refusal: null,
      failure: null,
    }
    let refusal: 'quota-exhausted' | null = null
    server.use(
      http.get('/api/edition', () =>
        HttpResponse.json(
          editionSummary({
            edition: 'pro',
            account: { id: 'acc_1', name: 'Saltbo' },
            hostedPurchaseUrl: 'https://cloud.test/billing',
            hostedDownload: { ...hostedDownload, refusal },
          }),
        ),
      ),
    )
    const { queryClient } = renderApp('/admin/downloaders')
    expect(await screen.findByText('This instance used 186 GiB this month')).toBeInTheDocument()
    expect(screen.getByText('of 300 GiB a month')).toBeInTheDocument()
    expect(screen.getByText('Saltbo · 300 GiB a month')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Buy traffic' })).toHaveAttribute('href', 'https://cloud.test/billing')
    expect(screen.getByText(/The monthly allowance resets on Jan 1 and is shared/u)).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    refusal = 'quota-exhausted'
    await queryClient.invalidateQueries()
    expect(await screen.findByRole('status')).toHaveTextContent(/allowance is used up this month/u)
  })

  it('shows what the hash cache sends and earns, and turns it off and on [spec: downloads/hash-cache/reporting/switch-shown]', async () => {
    serveNodes([hosted, nas], [])
    let isReporting = true
    let isCloudUp = false
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ account: { id: 'acc_1', name: 'Saltbo' } }))),
      http.get('/api/hash-cache-settings', () => HttpResponse.json({ isReporting, hitsLeft: 7 })),
      http.patch('/api/hash-cache-settings', async ({ request }) => {
        if (!isCloudUp) return HttpResponse.json({ title: 'The hash cache could not be reached' }, { status: 502 })
        expect(request.headers.get('Content-Type')).toBe('application/merge-patch+json')
        isReporting = ((await request.json()) as { isReporting: boolean }).isReporting
        return HttpResponse.json({ isReporting, hitsLeft: 7 })
      }),
    )
    renderApp('/admin/downloaders')
    expect(await screen.findByText('Reporting · 7 look-ups left')).toBeInTheDocument()
    const reporting = screen.getByRole('switch', { name: 'Hash cache' })
    expect(reporting).toBeChecked()
    expect(reporting).toHaveAccessibleDescription(/size and hashes are sent to the cloud.*you earn look-ups/u)

    fireEvent.click(reporting)
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved, and nothing changed.')
    expect(reporting).toBeChecked()

    isCloudUp = true
    fireEvent.click(reporting)
    expect(
      await screen.findByText(/Off: nothing is reported or looked up\. Your 7 look-ups are kept/u),
    ).toBeInTheDocument()
    expect(reporting).not.toBeChecked()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.click(reporting)
    expect(await screen.findByText('Reporting · 7 look-ups left')).toBeInTheDocument()
  })

  it('says until when reports earn nothing, and that the setting cannot be read', async () => {
    serveNodes([hosted, nas], [])
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ account: { id: 'acc_1', name: 'Saltbo' } }))),
      http.get('/api/hash-cache-settings', () =>
        HttpResponse.json({ isReporting: true, hitsLeft: 1, earningSuspendedUntil: '2027-01-20T12:00:00.000Z' }),
      ),
    )
    const { unmount } = renderApp('/admin/downloaders')
    expect(await screen.findByText(/1 look-up left · Reports earn nothing until Jan 20/u)).toBeInTheDocument()
    unmount()

    server.use(http.get('/api/hash-cache-settings', () => new HttpResponse(null, { status: 502 })))
    renderApp('/admin/downloaders')
    expect(await screen.findByText(/setting cannot be read right now/u)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Hash cache' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('says nothing about the hash cache without a cloud account', async () => {
    serveNodes([nas], [])
    server.use(http.get('/api/edition', () => HttpResponse.json(editionSummary({}))))
    renderApp('/admin/downloaders')
    expect(await screen.findByRole('link', { name: 'Connect cloud account' })).toBeInTheDocument()
    expect(screen.queryByText('Hash cache')).not.toBeInTheDocument()
  })

  it('says in words why no hosted node is assigned, and stops once one connects [spec: downloads/hosted/no-node-reason]', async () => {
    let current = downloader({
      ...hosted,
      healthStatus: 'offline',
      attachment: { attachmentId: 'att_1', status: 'failed', error: 'no-node-available' },
    })
    serveNodes([current], [])
    server.use(http.get('/api/downloaders', () => HttpResponse.json({ items: [current] })))
    const { queryClient } = renderApp('/admin/downloaders')
    expect(await screen.findByText(/no hosted-download node free right now/u)).toBeInTheDocument()
    expect(screen.queryByText(/no-node-available/u)).not.toBeInTheDocument()

    current = downloader({
      ...current,
      attachment: { attachmentId: 'att_1', status: 'failed', error: 'join-code-required' },
    })
    await queryClient.invalidateQueries()
    expect(await screen.findByText('The cloud has not assigned a node yet. Refresh to try again.')).toBeInTheDocument()

    current = downloader({ ...current, healthStatus: 'online' })
    await queryClient.invalidateQueries()
    await waitFor(() => expect(screen.queryByText(/has not assigned a node/u)).not.toBeInTheDocument())
  })

  it('offers only connecting a cloud account until one is connected', async () => {
    serveNodes([nas], [])
    server.use(
      http.get('/api/license', () => HttpResponse.json({ manageUrl: null, services: [] })),
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ used: { downloadNodes: 1 } }))),
    )
    renderApp('/admin/downloaders')
    expect(await screen.findByRole('link', { name: 'Connect cloud account' })).toHaveAttribute('href', '/admin/site')
    expect(screen.queryByRole('button', { name: 'Get started' })).not.toBeInTheDocument()
  })

  it('explains how to start hosted download from the offer', async () => {
    serveNodes([nas], [])
    server.use(
      http.get('/api/license', () =>
        HttpResponse.json({ manageUrl: null, account: { id: 'acc_1', name: 'Saltbo' }, services: [] }),
      ),
      http.get('/api/edition', () => HttpResponse.json(editionSummary({ used: { downloadNodes: 1 } }))),
    )
    renderApp('/admin/downloaders')
    fireEvent.click(await screen.findByRole('button', { name: 'Get started' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start hosted download' })
    expect(within(dialog).getByText('Connect a cloud account for a free monthly allowance')).toBeInTheDocument()
    expect(within(dialog).getByText('Pro adds more hosted download every month')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'Compare editions' })).toHaveAttribute('href', '/admin/site')
  })

  it('explains that a third own node needs Pro instead of opening Add node', async () => {
    serveNodes([nas], [])
    let served = false
    server.use(
      http.get('/api/edition', () => {
        served = true
        return HttpResponse.json(editionSummary({ used: { downloadNodes: 2 } }))
      }),
    )
    const { queryClient } = renderApp('/admin/downloaders')
    const add = await screen.findByRole('link', { name: 'Add node' })
    await waitFor(() => expect(served).toBe(true))
    await waitFor(() => expect(queryClient.getQueryState(queryKeys.edition)?.status).toBe('success'))
    fireEvent.click(add)
    expect(await screen.findByRole('dialog', { name: 'Download node limit reached' })).toBeInTheDocument()
    expect(screen.queryByText('Docker Compose')).not.toBeInTheDocument()
  })

  it('shows each node’s speed, tasks, this week’s downloads and the films it downloads [spec: downloads/nodes/node-status]', async () => {
    serveNodes([hosted, nas, office])
    renderApp('/admin/downloaders')

    const nasCard = await screen.findByRole('article', { name: '家里的 NAS' })
    expect(within(nasCard).getByText('Linux · amd64 · v0.9.2')).toBeInTheDocument()
    expect(within(nasCard).getByText('Online')).toBeInTheDocument()
    expect(within(nasCard).getByText('18.4 MB/s')).toBeInTheDocument()
    expect(within(nasCard).getByText('41 GiB')).toBeInTheDocument()
    expect(await within(nasCard).findByText('Oppenheimer · 1080p WEB-DL · 6.1 GB')).toBeInTheDocument()
    expect(within(nasCard).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '62')
    expect(within(nasCard).getByText(/12.1 MB\/s/)).toBeInTheDocument()

    const hostedSection = screen.getByRole('heading', { name: 'Hosted download', level: 2 }).closest('section')
    if (!hostedSection) throw new Error('Expected the hosted section.')
    expect(await within(hostedSection).findByText(/^Synced/u)).toBeInTheDocument()
  })

  it('says where an offline node’s tasks go and that its version is old, with the update command [spec: downloads/nodes/node-status]', async () => {
    serveNodes([hosted, nas, office])
    renderApp('/admin/downloaders')

    const card = await screen.findByRole('article', { name: '办公室的旧电脑' })
    expect(within(card).getByText(/^Offline since 3 days ago$/)).toBeInTheDocument()
    expect(within(card).getByText('—')).toBeInTheDocument()
    expect(within(card).getByText(/new tasks go to “Hosted download”/)).toBeInTheDocument()
    expect(within(card).getByText(/2 unfinished tasks wait for it/)).toBeInTheDocument()
    expect(within(card).getByText(/older version \(v0\.8\.7\); update it to v0\.9\.2/)).toBeInTheDocument()

    fireEvent.click(within(card).getByRole('button', { name: 'Show update command' }))
    expect(within(card).getByText(/docker compose pull && docker compose up -d/)).toBeInTheDocument()
  })

  it('shows the totals an online node reports and what it supports, asked for in the one node list request', async () => {
    const requested: string[] = []
    serveNodes([
      hosted,
      {
        ...nas,
        totals: {
          activeCount: 2,
          waitingCount: 1,
          stoppedCount: 4,
          downloadBps: 3 * MB,
          uploadBps: 0.5 * MB,
          diskFreeBytes: 120 * GIB,
          diskTotalBytes: 1024 * GIB,
          maxConcurrentTasks: 3,
        },
      },
      { ...office, totals: null },
    ])
    server.use(
      http.get('/api/downloaders', ({ request }) => {
        requested.push(new URL(request.url).search)
        return undefined
      }),
    )
    renderApp('/admin/downloaders')

    const card = await screen.findByRole('article', { name: '家里的 NAS' })
    expect(within(card).getByText('3 MB/s')).toBeInTheDocument()
    expect(within(card).getByText('Waiting').nextSibling).toHaveTextContent('1')
    expect(within(card).getByText('Stopped').nextSibling).toHaveTextContent('4')
    expect(within(card).getByText('Upload').nextSibling).toHaveTextContent('512 KB/s')
    expect(within(card).getByText('Free disk').nextSibling).toHaveTextContent('120 GiB of 1 TiB')
    expect(within(card).getByText('At once').nextSibling).toHaveTextContent('3')
    expect(within(within(card).getByRole('list', { name: 'Node supports' })).getAllByRole('listitem')).toHaveLength(3)
    expect(within(card).getByText('Magnet links')).toBeInTheDocument()

    const offline = screen.getByRole('article', { name: '办公室的旧电脑' })
    expect(within(offline).queryByText('Free disk')).not.toBeInTheDocument()
    expect(requested.every((search) => search === '?include=totals')).toBe(true)
  })

  it('names no handoff when no other node is online', async () => {
    serveNodes([office], [])
    renderApp('/admin/downloaders')

    const card = await screen.findByRole('article', { name: '办公室的旧电脑' })
    expect(within(card).getByText(/No other node is online/)).toBeInTheDocument()
    expect(screen.getByText(/Rather not run a machine/)).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Connect cloud account' })).toHaveAttribute('href', '/admin/site')
  })

  it('refreshes the license from the hosted download card', async () => {
    let synced = false
    serveNodes([hosted, nas])
    server.use(
      http.post('/api/license/syncs', () => {
        synced = true
        return HttpResponse.json(
          {
            id: crypto.randomUUID(),
            syncedAt: new Date().toISOString(),
            license: {
              manageUrl: 'https://cloud.test/instances',
              instanceId: 'ins_1',
              services: [],
              syncedAt: new Date().toISOString(),
            },
          },
          { status: 201 },
        )
      }),
    )
    renderApp('/admin/downloaders')

    const section = (await screen.findByRole('heading', { name: 'Hosted download', level: 2 })).closest('section')
    if (!section) throw new Error('Expected the hosted section.')
    fireEvent.click(await within(section).findByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(synced).toBe(true))
    expect(within(section).queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument()
  })

  it('opens Add node in place with a command for Docker, Compose, Synology and running directly, and closes when the node joins [spec: downloads/nodes/rename-and-remove]', async () => {
    const created = downloader({ id: '44444444-4444-7444-8444-444444444444', healthStatus: 'unknown' })
    let items: DownloaderSummary[] = [nas]
    let body: unknown = null
    const browsers: Array<{ send(data: string): void }> = []
    server.use(
      openLive(({ client }) => {
        browsers.push(client)
      }),
      http.get('/api/downloaders', () => HttpResponse.json({ items })),
      http.get('/api/license', () => HttpResponse.json({ manageUrl: 'https://cloud.test/instances', services: [] })),
      http.get('/api/node-tasks', () => HttpResponse.json(page([]))),
      http.post('/api/downloaders', async ({ request }) => {
        body = await request.json()
        items = [nas, created]
        return HttpResponse.json(created, { status: 201 })
      }),
      http.post(`/api/downloaders/${created.id}/join-codes`, () => HttpResponse.json(joinCode, { status: 201 })),
    )
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const { router } = renderApp('/admin/downloaders')

    fireEvent.click(await screen.findByRole('link', { name: 'Add node' }))
    const panel = await screen.findByRole('region', { name: 'Add node' })
    expect(await within(panel).findByText(/AIRTROVE_URL='https:\/\/airtrove\.example\.com'/)).toBeInTheDocument()
    expect(await within(panel).findByText(/NODE_TOKEN='akj_new_join_code_value'/)).toBeInTheDocument()
    expect(body).toMatchObject({ kind: 'agent', enabled: true })
    expect(router.state.location.search).toBe('?join=1')

    fireEvent.click(within(panel).getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith(buildNodeInstallCommand('docker', joinCode))

    fireEvent.click(within(panel).getByRole('button', { name: 'Docker Compose' }))
    expect(within(panel).getByText(/^services:/)).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Synology' }))
    expect(within(panel).getByText(/Container Manager/)).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Run directly' }))
    expect(within(panel).getByText(/\.\/downloader$/)).toBeInTheDocument()
    expect(within(panel).getByText('Waiting for the node to connect…')).toBeInTheDocument()

    await waitFor(() => expect(browsers.length).toBeGreaterThan(0))
    items = [nas, { ...created, node: { ...nas.node!, nodeName: 'garage-pc' } }]
    for (const browser of browsers) browser.send(JSON.stringify({ type: 'downloader.changed', id: created.id }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Add node' })).not.toBeInTheDocument())
    expect(await screen.findByText('“garage-pc” connected')).toBeInTheDocument()
  })

  it('creates the Add node downloader with only the fields it needs', async () => {
    const created = downloader({ id: '44444444-4444-7444-8444-444444444444', healthStatus: 'unknown' })
    let body: unknown = null
    server.use(
      http.get('/api/downloaders', () => HttpResponse.json({ items: [nas] })),
      http.get('/api/license', () => HttpResponse.json({ manageUrl: 'https://cloud.test/instances', services: [] })),
      http.get('/api/node-tasks', () => HttpResponse.json(page([]))),
      http.post('/api/downloaders', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json(created, { status: 201 })
      }),
      http.post(`/api/downloaders/${created.id}/join-codes`, () => HttpResponse.json(joinCode, { status: 201 })),
    )
    renderApp('/admin/downloaders')

    fireEvent.click(await screen.findByRole('link', { name: 'Add node' }))
    await screen.findByRole('region', { name: 'Add node' })
    await waitFor(() => expect(body).toEqual({ kind: 'agent', options: {}, enabled: true }))
  })

  it('removes the downloader it made when Add node is canceled before a node joins', async () => {
    const created = downloader({ id: '44444444-4444-7444-8444-444444444444' })
    let deleted = false
    server.use(
      http.get('/api/downloaders', () => HttpResponse.json({ items: [nas] })),
      http.get('/api/license', () => HttpResponse.json({ manageUrl: 'https://cloud.test/instances', services: [] })),
      http.get('/api/node-tasks', () => HttpResponse.json(page([]))),
      http.post('/api/downloaders', () => HttpResponse.json(created, { status: 201 })),
      http.post(`/api/downloaders/${created.id}/join-codes`, () => HttpResponse.json(joinCode, { status: 201 })),
      http.delete(`/api/downloaders/${created.id}`, () => {
        deleted = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/admin/downloaders?join=1')

    const panel = await screen.findByRole('region', { name: 'Add node' })
    await within(panel).findByText(/AIRTROVE_URL/)
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(deleted).toBe(true))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Add node' })).not.toBeInTheDocument())
  })

  it('reuses the downloader an earlier Add node made when the page reloads, instead of making another', async () => {
    const pending = downloader({ id: '55555555-5555-7555-8555-555555555555', healthStatus: 'unknown' })
    let creates = 0
    let issuedFor = ''
    server.use(
      http.get('/api/downloaders', () => HttpResponse.json({ items: [nas, pending] })),
      http.get('/api/license', () => HttpResponse.json({ manageUrl: 'https://cloud.test/instances', services: [] })),
      http.get('/api/node-tasks', () => HttpResponse.json(page([]))),
      http.post('/api/downloaders', () => {
        creates += 1
        return HttpResponse.json(pending, { status: 201 })
      }),
      http.post('/api/downloaders/:id/join-codes', ({ params }) => {
        issuedFor = String(params.id)
        return HttpResponse.json(joinCode, { status: 201 })
      }),
    )
    window.sessionStorage.setItem('pendingNode', pending.id)
    renderApp('/admin/downloaders?join=1')

    const panel = await screen.findByRole('region', { name: 'Add node' })
    await within(panel).findByText(/AIRTROVE_URL/)
    expect(issuedFor).toBe(pending.id)
    expect(creates).toBe(0)
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(1))
    window.sessionStorage.clear()
  })

  it('renames a node and asks before removing it [spec: downloads/nodes/rename-and-remove]', async () => {
    let patch: unknown = null
    let deleted = false
    serveNodes([nas], [])
    server.use(
      http.patch(`/api/downloaders/${nas.id}`, async ({ request }) => {
        patch = await request.json()
        return HttpResponse.json({ ...nas, description: 'Attic NAS' })
      }),
      http.delete(`/api/downloaders/${nas.id}`, () => {
        deleted = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/admin/downloaders')

    fireEvent.click(await screen.findByRole('button', { name: 'Edit “家里的 NAS”' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Attic NAS' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patch).toEqual({ description: 'Attic NAS', enabled: true }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.click(await screen.findByRole('button', { name: 'Edit “家里的 NAS”' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove node' }))
    const confirm = await screen.findByRole('dialog', { name: 'Delete this downloader?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove node' }))
    await waitFor(() => expect(deleted).toBe(true))
  })
})

describe('Admin › Downloads › Tasks', () => {
  function serveTasks(liveDetail: AdminDownloadTaskLive | null = null) {
    const queries: URLSearchParams[] = []
    const actions: string[] = []
    server.use(
      http.get('/api/downloaders', () => HttpResponse.json({ items: [nas, office] })),
      http.get('/api/members', () =>
        HttpResponse.json({
          items: [
            { id: 'admin-1', name: 'saltbo' },
            { id: 'mum', name: '妈妈' },
          ],
        }),
      ),
      http.get('/api/node-tasks', ({ request }) => {
        const params = new URL(request.url).searchParams
        queries.push(params)
        const group = params.get('group')
        return HttpResponse.json(page(group === 'failed' ? [failed] : [running, failed]))
      }),
      http.get('/api/node-tasks/:id', ({ params }) => {
        const base = params.id === failed.id ? failed : running
        const details: AdminDownloadTaskDetails = {
          ...base,
          storage: { id: 'drive', name: 'Google Drive' },
          destination: 'Airtrove/电影/奥本海默 (2023)/',
          pieces: base === running ? { count: 1460, length: 4 * MB } : null,
          files:
            base === running
              ? [
                  { path: 'Oppenheimer.2023.1080p.WEB-DL.mkv', sizeBytes: 6 * GB },
                  { path: 'Oppenheimer.2023.1080p.WEB-DL.chs.srt', sizeBytes: 98_000 },
                ]
              : [],
          watch: base === running ? { kind: 'movie', tmdbId: 872585 } : null,
          live: liveDetail && base === running ? liveDetail : null,
        }
        return HttpResponse.json(details)
      }),
      http.put('/api/downloads/:id/cancellation', ({ params }) => {
        actions.push(`cancel ${params.id}`)
        return HttpResponse.json({}, { status: 201 })
      }),
      http.post('/api/downloads/:id/retries', ({ params }) => {
        actions.push(`retry ${params.id}`)
        return HttpResponse.json({}, { status: 201 })
      }),
    )
    return { queries, actions }
  }

  it('shows a download’s torrent, transfer, source, storage and files, and cancels it [spec: downloads/tasks/showing/details]', async () => {
    const { actions } = serveTasks()
    renderApp('/admin/downloaders?tab=tasks')

    const detail = await screen.findByRole('complementary', { name: 'Task details' })
    expect(await within(detail).findByText('Oppenheimer.2023.1080p.WEB-DL.DDP5.1.H.264-FLUX')).toBeInTheDocument()
    expect(within(detail).getByText('b3f1c29e0a')).toBeInTheDocument()
    expect(within(detail).getByText('1460 × 4 MB')).toBeInTheDocument()
    expect(within(detail).getByText('Knaben')).toBeInTheDocument()
    expect(within(detail).getByText(/↓ 12.1 MB\/s · ↑ 1.2 MB\/s/)).toBeInTheDocument()
    expect(within(detail).getByText('Google Drive / Airtrove/电影/奥本海默 (2023)/')).toBeInTheDocument()
    expect(within(detail).getByText('Oppenheimer.2023.1080p.WEB-DL.chs.srt')).toBeInTheDocument()
    expect(within(detail).getByText(/Requested by saltbo/)).toBeInTheDocument()
    expect(within(detail).getByRole('link', { name: 'Watch while it downloads' })).toHaveAttribute(
      'href',
      '/watch/movie/872585',
    )

    expect(within(detail).queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(actions).toContain('cancel task-run'))
  })

  it('shows the connections, seeders, peers and each file’s progress its node reports', async () => {
    serveTasks({
      connections: 3,
      seeders: 2,
      peers: [
        { address: '203.0.113.7:51413', client: 'qBittorrent 4.6.5.0', downloadBps: 2 * MB, uploadBps: 0, progress: 1 },
        { address: '[2001:db8::1]:6881', client: null, downloadBps: 0, uploadBps: 64 * 1024, progress: 0.25 },
      ],
      files: [
        { path: '/data/downloads/x/Oppenheimer.2023.1080p.WEB-DL.mkv', sizeBytes: 6 * GB, completedBytes: 3 * GB },
        { path: '/data/downloads/x/Oppenheimer.2023.1080p.WEB-DL.chs.srt', sizeBytes: 98_000, completedBytes: 98_000 },
      ],
    })
    renderApp('/admin/downloaders?tab=tasks')

    const detail = await screen.findByRole('complementary', { name: 'Task details' })
    expect(await within(detail).findByText('3 connections · 2 seeders')).toBeInTheDocument()
    const files = within(detail).getByRole('region', { name: 'Files' })
    expect(within(files).getByText('Oppenheimer.2023.1080p.WEB-DL.mkv')).toBeInTheDocument()
    expect(within(files).getByText('3 GB of 6 GB · 50%')).toBeInTheDocument()
    expect(
      within(files).getByRole('progressbar', { name: '/data/downloads/x/Oppenheimer.2023.1080p.WEB-DL.chs.srt' }),
    ).toHaveAttribute('aria-valuenow', '100')
    const peers = within(detail).getByRole('region', { name: 'Peers' })
    expect(within(peers).getByText('Peers · 2')).toBeInTheDocument()
    expect(within(peers).getByText('203.0.113.7:51413')).toBeInTheDocument()
    expect(within(peers).getByText('qBittorrent 4.6.5.0')).toBeInTheDocument()
    expect(within(peers).getByText('Unknown client')).toBeInTheDocument()
    expect(within(peers).getByText('25%')).toBeInTheDocument()
  })

  it('lists a running download with the connections and seeders its node last reported [spec: downloads/tasks/progress/connections-and-seeders-shown]', async () => {
    serveTasks()
    server.use(
      http.get('/api/node-tasks', () =>
        HttpResponse.json(
          page([
            { ...running, connections: 7, seeders: 3 },
            { ...failed, connections: 4, seeders: 1 },
          ]),
        ),
      ),
    )
    renderApp('/admin/downloaders?tab=tasks')

    const list = await screen.findByRole('button', { name: /Oppenheimer\.2023/u, pressed: true })
    expect(within(list).getAllByText(/62% · .* · 7 connections · 3 seeders/u).length).toBeGreaterThan(0)
    expect(screen.queryByText(/4 connections/u)).toBeNull()
  })

  it('says why its node failed a download, keeping the node’s message for a closer look [spec: downloads/tasks/progress/failure-reason-shown]', async () => {
    serveTasks()
    const coded = {
      ...failed,
      error: 'upload: movie.mkv: storage rejected part 1 with HTTP 403',
      failureCode: 'storage-rejected' as const,
    }
    server.use(
      http.get('/api/node-tasks', () => HttpResponse.json(page([coded]))),
      http.get('/api/node-tasks/:id', () =>
        HttpResponse.json({
          ...coded,
          storage: null,
          destination: null,
          pieces: null,
          files: [],
          watch: null,
          live: null,
        }),
      ),
    )
    renderApp('/admin/downloaders?tab=tasks')

    const detail = await screen.findByRole('complementary', { name: 'Task details' })
    const reason = await within(detail).findByText('The storage refused the uploaded files.')
    expect(reason).toHaveAttribute('title', 'upload: movie.mkv: storage rejected part 1 with HTTP 403')
  })

  it('pauses a download running on its node and resumes it', async () => {
    serveTasks()
    let current: AdminDownloadTask = { ...running, pausable: true }
    const calls: string[] = []
    server.use(
      http.get('/api/node-tasks/:id', () =>
        HttpResponse.json({
          ...current,
          storage: null,
          destination: null,
          pieces: null,
          files: [],
          watch: null,
          live: null,
        }),
      ),
      http.put('/api/downloads/:id/suspension', ({ params }) => {
        calls.push(`pause ${params.id}`)
        current = { ...current, status: 'paused', pausable: false }
        return HttpResponse.json({}, { status: 201 })
      }),
      http.delete('/api/downloads/:id/suspension', ({ params }) => {
        calls.push(`resume ${params.id}`)
        current = { ...current, status: 'resuming', pausable: true }
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/admin/downloaders?tab=tasks')

    const detail = await screen.findByRole('complementary', { name: 'Task details' })
    fireEvent.click(await within(detail).findByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(calls).toEqual(['pause task-run']))
    fireEvent.click(await within(detail).findByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(calls).toEqual(['pause task-run', 'resume task-run']))
  })

  it('filters by state, node and requester, and offers a failed download another release or a retry [spec: downloads/tasks/showing/details]', async () => {
    const { queries, actions } = serveTasks()
    const { router } = renderApp('/admin/downloaders?tab=tasks')

    const states = await screen.findByRole('group', { name: 'Filter by state' })
    expect(await within(states).findByRole('button', { name: /^Failed\s*1$/ })).toBeInTheDocument()
    fireEvent.click(within(states).getByRole('button', { name: /^Failed\s*1$/ }))
    await waitFor(() => expect(queries.at(-1)?.get('group')).toBe('failed'))

    fireEvent.click(screen.getByRole('button', { name: /^Node：All/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '办公室的旧电脑' }))
    await waitFor(() => expect(queries.at(-1)?.get('downloaderId')).toBe(office.id))

    fireEvent.click(screen.getByRole('button', { name: /^Requested by：All/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '妈妈' }))
    await waitFor(() => expect(queries.at(-1)?.get('requesterId')).toBe('mum'))
    expect(router.state.location.search).toBe(`?tab=tasks&group=failed&node=${office.id}&requester=mum`)

    fireEvent.click(await screen.findByRole('button', { name: /The Zone of Interest/ }))
    const detail = await screen.findByRole('complementary', { name: 'Task details' })
    expect(await within(detail).findByText('No peers for <magnet>')).toBeInTheDocument()
    expect(within(detail).queryByRole('link', { name: 'Watch while it downloads' })).not.toBeInTheDocument()
    expect(within(detail).getByRole('link', { name: 'Pick another release' })).toHaveAttribute(
      'href',
      '/admin/requests?tab=all&pick=request-2',
    )
    fireEvent.click(within(detail).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(actions).toContain('retry task-fail'))
  })

  it('shows the commit a node was built from beside its version, and only the version for an older node [spec: downloads/nodes/commit-beside-version-on-card]', async () => {
    const stamped = downloader({
      id: '66666666-6666-7666-8666-666666666666',
      description: 'Stamped node',
      node: {
        ...nas.node!,
        agentVersion: '1.2.0',
        agentCommit: 'abc1234',
      },
    })
    const nullCommit = downloader({
      id: '77777777-7777-7777-8777-777777777777',
      description: 'Null commit node',
      healthStatus: 'offline',
      node: {
        ...office.node!,
        agentVersion: '0.8.7',
        agentCommit: null,
      },
    })
    serveNodes([stamped, office, nullCommit], [])
    renderApp('/admin/downloaders')

    const stampedCard = await screen.findByRole('article', { name: 'Stamped node' })
    expect(within(stampedCard).getByText('Linux · amd64 · v1.2.0 · abc1234')).toBeInTheDocument()

    const oldCard = screen.getByRole('article', { name: '办公室的旧电脑' })
    expect(within(oldCard).getByText('Linux · amd64 · v0.8.7')).toBeInTheDocument()
    expect(within(oldCard).queryByText(/v0\.8\.7 ·/u)).not.toBeInTheDocument()
    expect(within(oldCard).queryByText(/undefined|null/u)).not.toBeInTheDocument()

    const nullCard = screen.getByRole('article', { name: 'Null commit node' })
    expect(within(nullCard).getByText('Linux · amd64 · v0.8.7')).toBeInTheDocument()
    expect(within(nullCard).queryByText(/v0\.8\.7 ·/u)).not.toBeInTheDocument()
    expect(within(nullCard).queryByText(/undefined|null/u)).not.toBeInTheDocument()
  })
})

describe('compareVersions', () => {
  it('orders agent versions by their numbers', () => {
    expect(compareVersions('0.8.7', '0.9.2')).toBeLessThan(0)
    expect(compareVersions('v0.10.0', '0.9.2')).toBeGreaterThan(0)
    expect(compareVersions('1.0', '1.0.0')).toBe(0)
  })
})
