import type { StorageScan, StorageScanFile, StorageScanFileCandidate, StorageUsageReport } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { StorageSummary } from '@shared/types/storage'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import dayjs from 'dayjs'
import { type HttpHandler, HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import i18n from '@/app/i18n'
import { createLiveEventHandler } from '@/shared/lib/live'
import { editionSummary, editionUpgrade } from '@/test/edition'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { renderApp } from '@/test/render-app'

const now = Date.now()

const sampleStorages: StorageSummary[] = [
  {
    id: '01950000-0000-7000-8000-000000000001',
    name: 'Primary S3',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media-bucket',
    region: 'us-east-1',
    prefix: 'downloads',
    directories: {},
    capacityBytes: null,
    forcePathStyle: true,
    playbackRoute: null,
    isDefault: true,
    isEnabled: true,
    credentialsConfigured: true,
    healthStatus: 'online',
    healthMessage: 'Connection check succeeded.',
    healthCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: '01950000-0000-7000-8000-000000000002',
    name: 'Personal ZPan',
    kind: 'zpan',
    endpoint: 'https://drive.zpan.space',
    bucket: 'default',
    region: 'auto',
    prefix: 'movies',
    directories: {},
    capacityBytes: null,
    forcePathStyle: true,
    playbackRoute: null,
    isDefault: false,
    isEnabled: true,
    credentialsConfigured: true,
    healthStatus: 'unknown',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: '01950000-0000-7000-8000-000000000003',
    name: 'Archive GDrive',
    kind: 'google_drive',
    endpoint: 'https://www.googleapis.com',
    bucket: 'folder_root',
    region: 'auto',
    prefix: null,
    directories: {},
    capacityBytes: null,
    forcePathStyle: true,
    playbackRoute: null,
    isDefault: false,
    isEnabled: true,
    credentialsConfigured: true,
    healthStatus: 'online',
    healthMessage: 'Connection check succeeded.',
    healthCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: '01950000-0000-7000-8000-000000000004',
    name: 'Media OneDrive',
    kind: 'onedrive',
    endpoint: 'https://graph.microsoft.com',
    bucket: 'me/drive',
    region: 'auto',
    prefix: 'media',
    directories: {},
    capacityBytes: null,
    forcePathStyle: true,
    playbackRoute: null,
    isDefault: false,
    isEnabled: true,
    credentialsConfigured: true,
    healthStatus: 'online',
    healthMessage: 'Connection check succeeded.',
    healthCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  },
]

const GB = 1024 ** 3
const TB = 1024 ** 4

function storageExtras(
  input: { usage?: StorageUsageReport; scans?: StorageScan[]; files?: StorageScanFile[] } = {},
): HttpHandler[] {
  return [
    http.get('/api/storage-usage', () =>
      HttpResponse.json(input.usage ?? { storages: [], library: { movies: 0, series: 0, episodes: 0 } }),
    ),
    http.get('/api/storage-scans', () =>
      HttpResponse.json({
        items: input.scans ?? [],
        pagination: { page: 1, pageSize: 20, totalItems: input.scans?.length ?? 0, totalPages: 1 },
      }),
    ),
    http.get('/api/storage-scan-files', ({ request }) => {
      const storageId = new URL(request.url).searchParams.get('storageId')
      const files = input.files ?? []
      const countsByStorage: Record<string, number> = {}
      for (const file of files) countsByStorage[file.storageId] = (countsByStorage[file.storageId] ?? 0) + 1
      return HttpResponse.json({
        ...paged({ items: storageId ? files.filter((file) => file.storageId === storageId) : files }),
        countsByStorage,
      })
    }),
  ]
}

function scanFile(id: string, name: string, overrides: Partial<StorageScanFile> = {}): StorageScanFile {
  return {
    id,
    scanId: 'scan-1',
    storageId: sampleStorages[3]!.id,
    path: `Movies/${name}`,
    name,
    sizeBytes: 2 * GB,
    collectionType: 'movies',
    status: 'unidentified',
    reason: 'no_match',
    error: null,
    guess: { title: 'Zone of Interest', creator: null, year: 2023, seasonNumber: null, episodeNumber: null },
    guessed: false,
    media: null,
    match: null,
    scannedAt: new Date(now - 86_400_000).toISOString(),
    ...overrides,
  }
}

function serveMatchWorkspace(
  drive: StorageSummary,
  initialFiles: StorageScanFile[],
  options: {
    candidates?: Record<string, StorageScanFileCandidate[]>
    usageDelayMs?: number
    filesDelay?: () => Promise<void> | undefined
    onSkip?: (id: string) => Promise<Response | null | undefined> | Response | null | undefined
  } = {},
) {
  let files = [...initialFiles]
  const skipped: string[] = []
  const matched: unknown[] = []
  server.use(
    http.get('/api/edition', () => HttpResponse.json(editionSummary())),
    http.get('/api/storages', () =>
      HttpResponse.json({ items: [drive], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
    ),
    http.get('/api/storage-usage', async () => {
      if (options.usageDelayMs) await new Promise((resolve) => setTimeout(resolve, options.usageDelayMs))
      return HttpResponse.json({ storages: [], library: { movies: 0, series: 0, episodes: 0 } })
    }),
    http.get('/api/storage-scans', () =>
      HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
    ),
    http.get('/api/storage-scan-files', async () => {
      await options.filesDelay?.()
      return HttpResponse.json({ ...paged({ items: files }), countsByStorage: {} })
    }),
    http.get('/api/storage-scan-files/:id/candidates', ({ params }) =>
      HttpResponse.json({ items: options.candidates?.[String(params.id)] ?? [] }),
    ),
    http.put('/api/storage-scan-files/:id/match', async ({ params, request }) => {
      matched.push({ id: params.id, body: await request.json() })
      files = files.filter((file) => file.id !== params.id)
      return HttpResponse.json({ ...scanFile(String(params.id), 'x'), status: 'matched' })
    }),
    http.put('/api/storage-scan-files/:id/skip', async ({ params }) => {
      const id = String(params.id)
      skipped.push(id)
      const result = await options.onSkip?.(id)
      if (result) return result
      files = files.filter((file) => file.id !== id)
      return HttpResponse.json({ ...scanFile(id, 'x'), status: 'skipped' })
    }),
    http.get('/api/catalog/items', () => HttpResponse.json({ items: [media(1, 'Concert Film')] })),
    http.get('/api/library-titles', () => HttpResponse.json(paged({ items: [], genres: [] }))),
  )
  return { skipped, matched }
}

function driveStorage(id: string, name: string, kind: StorageSummary['kind']): StorageSummary {
  return {
    ...sampleStorages[1]!,
    id,
    name,
    kind,
    endpoint: 'https://pan.quark.cn',
    bucket: 'default',
    region: 'auto',
    prefix: 'Airtrove',
    healthStatus: 'unknown',
    healthMessage: null,
    healthCheckedAt: null,
  }
}

function usageReport(storages: StorageUsageReport['storages']): StorageUsageReport {
  return { storages, library: { movies: 0, series: 0, episodes: 0 } }
}

function usageEntry(storageId: string, account?: { name?: string | null; tier?: string | null }) {
  return {
    storageId,
    totalBytes: 10 * GB,
    usedBytes: 2 * GB,
    ...(account ? { account } : {}),
    byKind: { movie: 2 * GB, series: 0, music: 0, book: 0, unidentified: 0 },
  }
}

const folderChangeNotice =
  'Files already here stay where they are, and only new downloads go to the new folder. The next scan takes files outside the new folder out of the library until you choose the old folder and scan again.'
const folderChangePlaybackNotice = 'Files already in the library cannot be played while another folder is chosen.'

function storagesApi(
  storages: StorageSummary[],
  options: {
    usage?: StorageUsageReport
    listing?: (body: Record<string, unknown>) => { items: { name: string; locator: string }[] } | Response
    patch?: (storage: StorageSummary, body: Record<string, unknown>) => StorageSummary
    listingBodies?: unknown[]
    patchBodies?: Array<{ id: string; body: Record<string, unknown> }>
  } = {},
): HttpHandler[] {
  const current = new Map(storages.map((item) => [item.id, item]))
  return [
    http.get('/api/edition', () => HttpResponse.json(editionSummary())),
    ...storageExtras({ usage: options.usage }),
    http.get('/api/storages', () =>
      HttpResponse.json({
        items: [...current.values()],
        pagination: { page: 1, pageSize: 50, totalItems: current.size, totalPages: 1 },
      }),
    ),
    ...storages.flatMap((storage) => [
      http.get(`/api/storages/${storage.id}`, () => {
        const item = current.get(storage.id) as StorageSummary
        return HttpResponse.json(item, { headers: { ETag: `"storage-${item.id}-${item.updatedAt}"` } })
      }),
      http.patch(`/api/storages/${storage.id}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        options.patchBodies?.push({ id: storage.id, body })
        const item = current.get(storage.id) as StorageSummary
        const next = options.patch
          ? options.patch(item, body)
          : ({ ...item, ...body, updatedAt: item.updatedAt + 1 } as StorageSummary)
        current.set(storage.id, next)
        return HttpResponse.json(next, {
          headers: { ETag: `"storage-${next.id}-${next.updatedAt}"` },
        })
      }),
    ]),
    http.post('/api/storage-folder-listings', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      options.listingBodies?.push(body)
      const result = options.listing?.(body) ?? { items: [] }
      return result instanceof Response ? result : HttpResponse.json(result)
    }),
  ]
}

function media(id: number, title: string, kind: MediaSearchItem['kind'] = 'movie'): MediaSearchItem {
  return {
    id,
    kind,
    title,
    originalTitle: title,
    overview: '',
    posterUrl: `https://image.tmdb.org/t/p/w342/${id}.jpg`,
    backdropUrl: null,
    releaseYear: '2023',
    rating: null,
    genres: [],
  }
}

async function openStorageMenu(name: string) {
  const card = await screen.findByRole('article', { name })
  fireEvent.click(within(card).getByRole('button', { name: /^More for|的更多操作$/ }))
  return within(await screen.findByRole('menu'))
}

async function openEditSheet(name: string, action = 'Edit storage') {
  fireEvent.click((await openStorageMenu(name)).getByRole('menuitem', { name: action }))
}

describe('StoragesPage', () => {
  it('shows a single Add storage button when no storages are configured', async () => {
    server.use(
      ...storageExtras(),
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
    )
    renderApp('/admin/storages')
    expect(await screen.findByText('No storage connected yet')).toBeInTheDocument()
    const addButtons = screen.getAllByRole('button', { name: 'Add storage' })
    expect(addButtons).toHaveLength(1)
    fireEvent.click(addButtons[0]!)
    expect(await screen.findByRole('button', { name: /Cloudflare R2/u })).toBeInTheDocument()
  })

  it('explains a reached limit with every edition that lifts it, and no Pro marks on the page [spec: editions/pro-required-dialog]', async () => {
    const [first] = sampleStorages
    server.use(
      ...storageExtras(),
      http.get('/api/edition', () =>
        HttpResponse.json(
          editionSummary({
            used: { storages: 2 },
            upgrades: [editionUpgrade('plus', 'Plus', { storages: 3 }), editionUpgrade('pro', 'Pro')],
          }),
        ),
      ),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [first], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
    )
    renderApp('/admin/storages')
    const add = await screen.findByRole('button', { name: 'Add storage' })
    expect(screen.queryByText(/\bPro\b/u)).not.toBeInTheDocument()
    await waitFor(() => {
      fireEvent.click(add)
      expect(screen.getByRole('dialog', { name: 'Storage limit reached' })).toBeInTheDocument()
    })
    const dialog = screen.getByRole('dialog', { name: 'Storage limit reached' })
    expect(within(dialog).getByText(/This edition connects no more storages/u)).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /Plus.*Up to 3/u })).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /Pro.*No cap/u })).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'Compare editions' })).toHaveAttribute('href', '/admin/site')
    expect(screen.queryByRole('button', { name: /Cloudflare R2/u })).not.toBeInTheDocument()
  })

  it('offers only the editions above the one held [spec: editions/upgrade-choices]', async () => {
    server.use(
      ...storageExtras(),
      http.get('/api/edition', () =>
        HttpResponse.json(
          editionSummary({
            edition: 'plus',
            editionName: 'Plus',
            features: [],
            used: { storages: 3 },
            limits: { storages: 3 },
            upgrades: [editionUpgrade('pro', 'Pro')],
          }),
        ),
      ),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: sampleStorages.slice(0, 3),
          pagination: { page: 1, pageSize: 50, totalItems: 3, totalPages: 1 },
        }),
      ),
    )
    renderApp('/admin/storages')
    fireEvent.click(await screen.findByRole('button', { name: 'Add storage' }))
    const dialog = await screen.findByRole('dialog', { name: 'Storage limit reached' })
    expect(within(dialog).queryByRole('link', { name: /Plus/u })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /Pro.*No cap/u })).toBeInTheDocument()
  })

  it('closes the drawer and explains Pro when the server refuses one more storage [spec: editions/pro-required-dialog]', async () => {
    server.use(
      ...storageExtras(),
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.post('/api/storages', () => {
        return HttpResponse.json(
          { type: 'https://app.test/problems/pro-required', status: 403, limit: 'storages', max: 1 },
          { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    renderApp('/admin/storages')
    const [add] = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(add!)
    fireEvent.click(await screen.findByRole('button', { name: /Cloudflare R2/u }))
    fireEvent.change(screen.getByPlaceholderText('a1b2c3d4e5f6...'), { target: { value: 'acc123' } })
    fireEvent.change(screen.getByPlaceholderText('airtrove-media'), { target: { value: 'media-bucket' } })
    fireEvent.change(screen.getByPlaceholderText('AKIA...'), { target: { value: 'r2-key' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'r2-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & connect' }))

    const dialog = await screen.findByRole('dialog', { name: 'Storage limit reached' })
    expect(within(dialog).getByText(/This edition connects no more storages/u)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Finish & connect' })).not.toBeInTheDocument())
  })

  it('keeps the completion step after saving instead of starting the next storage [spec: storages/add-guided]', async () => {
    const created: StorageSummary = {
      ...sampleStorages[0]!,
      id: '01950000-0000-7000-8000-0000000000aa',
      name: 'Home R2',
    }
    let saved = false
    server.use(
      ...storageExtras(),
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      http.get('/api/storages', () => {
        const items = saved ? [created] : []
        return HttpResponse.json({
          items,
          pagination: { page: 1, pageSize: 50, totalItems: items.length, totalPages: 1 },
        })
      }),
      http.post('/api/storages', () => {
        saved = true
        return HttpResponse.json({ item: created }, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () =>
        HttpResponse.json({ status: 'online', message: 'ok', checkedAt: new Date(now).toISOString() }),
      ),
    )
    renderApp('/admin/storages')
    const [add] = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(add!)
    fireEvent.click(await screen.findByRole('button', { name: /Cloudflare R2/u }))
    fireEvent.change(screen.getByPlaceholderText('a1b2c3d4e5f6...'), { target: { value: 'acc123' } })
    fireEvent.change(screen.getByPlaceholderText('airtrove-media'), { target: { value: 'media-bucket' } })
    fireEvent.change(screen.getByPlaceholderText('AKIA...'), { target: { value: 'r2-key' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'r2-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & connect' }))

    const done = await screen.findByRole('button', { name: 'Done' })
    await waitFor(() => expect(saved).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('button', { name: /Cloudflare R2/u })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Done' })).toBe(done)
    fireEvent.click(done)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument())
  })

  it('offers ZPan first, with the official ZPan behind the advanced options [spec: storages/add-guided]', async () => {
    server.use(
      ...storageExtras(),
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
    )
    renderApp('/admin/storages')
    const [add] = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(add!)
    const providers = await screen.findAllByRole('button', {
      name: /Sign in to ZPan|Zero egress|Google Drive|OneDrive/u,
    })
    expect(providers[0]).toHaveTextContent('ZPan')

    fireEvent.click(providers[0]!)
    expect(await screen.findByRole('button', { name: /Authorize/u })).toBeInTheDocument()
    expect(screen.queryByText('How to connect ZPan')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('https://drive.zpan.space')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Advanced options' }))
    expect(screen.getByDisplayValue('https://drive.zpan.space')).toBeInTheDocument()
  })

  it('renders S3, ZPan, Google Drive, and OneDrive storages and probes health', async () => {
    let probedId: string | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: sampleStorages,
          pagination: { page: 1, pageSize: 50, totalItems: sampleStorages.length, totalPages: 1 },
        }),
      ),
      http.get('/api/storages/:storageId/health', ({ params }) => {
        probedId = String(params.storageId)
        return HttpResponse.json({
          status: 'online',
          message: 'Connection check succeeded.',
          checkedAt: Date.now(),
        })
      }),
    )

    renderApp('/admin/storages')

    expect(await screen.findByText('Primary S3')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Storages' })).toBeInTheDocument()
    expect(screen.queryByText('Where finished downloads are uploaded, shared by all users')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Storages' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add storage' })).toBeInTheDocument()
    const primary = screen.getByRole('article', { name: 'Primary S3' })
    expect(within(primary).getByText('/downloads')).toBeInTheDocument()
    expect(within(primary).getByText('Main')).toBeInTheDocument()
    expect(within(primary).getByText('Connected')).toBeInTheDocument()
    const zpan = screen.getByRole('article', { name: 'Personal ZPan' })
    expect(within(zpan).getByText('/movies')).toBeInTheDocument()
    expect(within(zpan).getByText('Connection not checked')).toBeInTheDocument()
    expect(within(screen.getByRole('article', { name: 'Archive GDrive' })).getByText('/')).toBeInTheDocument()
    expect(within(screen.getByRole('article', { name: 'Media OneDrive' })).getByText('/media')).toBeInTheDocument()

    fireEvent.click((await openStorageMenu('Personal ZPan')).getByRole('menuitem', { name: 'Check connection' }))
    expect(await within(zpan).findByText('Connected')).toBeInTheDocument()
    await waitFor(() => {
      expect(probedId).toBe(sampleStorages[1]!.id)
    })
  })

  it('keeps the line selectable when Quark cannot discard test data', async () => {
    const drive = { ...driveStorage('quark-open', 'Quark Open', 'quark'), uploadRoute: 'direct' as const }
    server.use(...storagesApi([drive]))
    renderApp('/admin/storages')
    fireEvent.click((await openStorageMenu('Quark Open')).getByRole('menuitem', { name: 'Upload line' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Upload line' }))
    expect(dialog.getByText(/cannot cancel test uploads/)).toBeVisible()
    expect(dialog.getByRole('button', { name: 'Test all lines' })).toBeDisabled()
    expect(dialog.getByRole('radio', { name: /Southeast Asia/ })).toBeEnabled()
  })

  it('[spec: upload-lines/choose] measures uploads from the selected node and changes only the upload line', async () => {
    const drive = {
      ...driveStorage('01950000-0000-7000-8000-00000000000a', 'UC Drive', 'uc'),
      playbackRoute: 'airtrove' as const,
      uploadRoute: 'direct' as const,
    }
    const patchBodies: Array<{ id: string; body: Record<string, unknown> }> = []
    const tested: string[] = []
    server.use(
      ...storagesApi([drive], { patchBodies }),
      http.get('/api/downloaders', () =>
        HttpResponse.json({
          items: [
            { id: 'nas', description: 'NAS', enabled: true, healthStatus: 'online' },
            { id: 'north', description: 'Northern node', enabled: true, healthStatus: 'online' },
          ],
        }),
      ),
      http.post(`/api/storages/${drive.id}/upload-tests`, async ({ request }) => {
        const { downloaderId, route } = (await request.json()) as { downloaderId: string; route: string }
        tested.push(`${downloaderId}-${route}`)
        if (route === 'direct') return HttpResponse.json({}, { status: 502 })
        return HttpResponse.json({
          elapsedMs: route === 'apac-se' ? 1000 : 2000,
          sizeBytes: 4194304,
          colo: route === 'apac-se' ? 'HKG' : null,
        })
      }),
    )
    renderApp('/admin/storages')
    fireEvent.click((await openStorageMenu('UC Drive')).getByRole('menuitem', { name: 'Upload line' }))
    const dialog = await screen.findByRole('dialog', { name: 'Upload line' })
    const line = (name: RegExp) => within(dialog).getByRole('radio', { name })
    expect(line(/Direct to the drive.*In use/)).toBeChecked()
    const picker = await within(dialog).findByText('NAS')
    fireEvent.click(picker)
    const northern = await screen.findByRole('option', { name: 'Northern node' })
    fireEvent.pointerDown(northern, { pointerType: 'mouse', button: 0 })
    fireEvent.click(northern, { detail: 1 })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test all lines' }))
    await waitFor(() => expect(line(/Southeast Asia/)).toHaveAccessibleName(/Fastest.*HKG.*1.00 s/))
    expect(line(/Direct to the drive/)).toHaveAccessibleName(/Upload failed/)
    expect(tested).toHaveLength(10)
    expect(tested.every((value) => value.startsWith('north-'))).toBe(true)
    expect(patchBodies).toEqual([])
    fireEvent.click(line(/Southeast Asia/))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to this line' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(patchBodies).toEqual([{ id: drive.id, body: { uploadRoute: 'apac-se' } }])
    fireEvent.click((await openStorageMenu('UC Drive')).getByRole('menuitem', { name: 'Upload line' }))
    expect(await screen.findByRole('radio', { name: /Southeast Asia.*In use/ })).toBeChecked()
  })

  it('[spec: upload-lines/choose] stops testing when the node cannot upload a sample', async () => {
    const drive = {
      ...driveStorage('01950000-0000-7000-8000-00000000000a', 'UC Drive', 'uc'),
      uploadRoute: 'direct' as const,
    }
    let calls = 0
    server.use(
      ...storagesApi([drive]),
      http.get('/api/downloaders', () =>
        HttpResponse.json({ items: [{ id: 'nas', description: 'NAS', enabled: true, healthStatus: 'online' }] }),
      ),
      http.post(`/api/storages/${drive.id}/upload-tests`, () => {
        calls++
        return HttpResponse.json({}, { status: 409 })
      }),
    )
    renderApp('/admin/storages')
    fireEvent.click((await openStorageMenu('UC Drive')).getByRole('menuitem', { name: 'Upload line' }))
    const dialog = await screen.findByRole('dialog', { name: 'Upload line' })
    await within(dialog).findByText('NAS')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test all lines' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('unavailable or out of date')
    expect(calls).toBe(1)
  })

  it('[spec: cloud-drives/playback-line-tested] times the lines five at a time, marks the fastest and switches only when asked', async () => {
    const drive = {
      ...driveStorage('01950000-0000-7000-8000-00000000000a', 'PikPak', 'pikpak'),
      playbackRoute: 'airtrove' as const,
    }
    const patchBodies: Array<{ id: string; body: Record<string, unknown> }> = []
    const timed: string[] = []
    let releaseFirstBatch = () => {}
    const firstBatch = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve
    })
    server.use(
      ...storagesApi([sampleStorages[0]!, drive], { patchBodies }),
      http.get(`/api/storages/${drive.id}/playback-sample`, async ({ request }) => {
        const route = new URL(request.url).searchParams.get('route')!
        timed.push(route)
        await firstBatch
        if (route === 'direct') return HttpResponse.error()
        if (route === 'oc') return new HttpResponse(null, { status: 502 })
        return HttpResponse.arrayBuffer(new ArrayBuffer(route === 'apac-se' ? 30_000_000 : 1000))
      }),
    )
    renderApp('/admin/storages')

    const bucketMenu = await openStorageMenu('Primary S3')
    expect(bucketMenu.queryByRole('menuitem', { name: 'Playback line' })).not.toBeInTheDocument()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    fireEvent.click((await openStorageMenu('PikPak')).getByRole('menuitem', { name: 'Playback line' }))
    const dialog = await screen.findByRole('dialog', { name: 'Playback line' })
    const line = (name: RegExp) => within(dialog).getByRole('radio', { name })
    expect(line(/Through Airtrove \(default\).*In use/)).toBeChecked()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Test all lines' }))
    await waitFor(() => expect(timed).toHaveLength(5))
    expect(within(dialog).getAllByLabelText('Testing')).toHaveLength(5)
    releaseFirstBatch()
    await waitFor(() => expect(line(/Southeast Asia/)).toHaveAccessibleName(/Fastest/))
    expect([...timed].sort()).toEqual(
      ['direct', 'airtrove', 'wnam', 'enam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc'].sort(),
    )
    expect(line(/Directly/)).toHaveAccessibleName(/Browser cannot time it/)
    expect(line(/Oceania/)).toHaveAccessibleName(/Could not read/)
    expect(patchBodies).toEqual([])

    fireEvent.click(line(/Southeast Asia/))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to this line' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(patchBodies).toEqual([{ id: drive.id, body: { playbackRoute: 'apac-se' } }])
  })

  it('re-authorizes a ZPan storage in a popup and saves the new authorization', async () => {
    let patchBody: Record<string, unknown> | null = null
    const target = sampleStorages[1]!
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [target],
          pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.get(`/api/storages/${target.id}`, () =>
        HttpResponse.json(target, { headers: { ETag: `"storage-${target.id}-${target.updatedAt}"` } }),
      ),
      http.patch(`/api/storages/${target.id}`, async ({ request }) => {
        patchBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(target, { headers: { ETag: `"storage-${target.id}-${target.updatedAt + 1}"` } })
      }),
    )
    const popup = { closed: false, location: { replace: vi.fn() } }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    renderApp('/admin/storages')
    await openEditSheet('Personal ZPan')
    fireEvent.click(await screen.findByRole('button', { name: /re-authorize|重新授权/i }))
    expect(open).toHaveBeenCalledWith('', 'zpan-authorization', expect.any(String))
    await waitFor(() =>
      expect(popup.location.replace).toHaveBeenCalledWith(
        new URL(
          `/api/zpan-authorization?${new URLSearchParams({ endpoint: target.endpoint ?? '' })}`,
          window.location.origin,
        ).toString(),
      ),
    )

    const post = (source: unknown) => {
      const event = new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'zpan-authorization', endpoint: target.endpoint, authorization: 'sealed-grant' },
      })
      Object.defineProperty(event, 'source', { value: source })
      window.dispatchEvent(event)
    }
    post({})
    post(popup)
    await screen.findByText(/takes effect when you save|保存生效/i)

    fireEvent.click(screen.getByRole('button', { name: /save changes|保存更改/i }))
    await waitFor(() => expect(patchBody).toMatchObject({ credentials: { authorization: 'sealed-grant' } }))
    open.mockRestore()
  })

  it('authorizes a Google Drive storage in a popup and creates it with the granted refresh token', async () => {
    const created: StorageSummary = {
      id: '01950000-0000-7000-8000-000000000098',
      name: 'Google Drive',
      kind: 'google_drive',
      endpoint: 'https://www.googleapis.com',
      bucket: 'root',
      region: 'auto',
      prefix: null,
      directories: {},
      capacityBytes: null,
      forcePathStyle: true,
      playbackRoute: null,
      isDefault: true,
      isEnabled: true,
      credentialsConfigured: true,
      healthStatus: 'online',
      healthMessage: 'Connection check succeeded.',
      healthCheckedAt: now,
      createdAt: now,
      updatedAt: now,
    }
    let startBody: unknown = null
    let createBody: Record<string, unknown> | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.post('/api/google-drive-authorizations', async ({ request }) => {
        startBody = await request.json()
        return HttpResponse.json(
          { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1' },
          { status: 201 },
        )
      }),
      http.post('/api/storages', async ({ request }) => {
        createBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(created, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () =>
        HttpResponse.json({ status: 'online', message: 'Connection check succeeded.', checkedAt: now }),
      ),
    )
    const popup = { closed: false, close: vi.fn(), location: { replace: vi.fn() } }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    renderApp('/admin/storages')
    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)
    fireEvent.click(await screen.findByRole('button', { name: /Google Drive/ }))
    fireEvent.change(screen.getByPlaceholderText('OAuth Client ID'), { target: { value: 'google-client-id' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'google-client-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))

    await waitFor(() =>
      expect(popup.location.replace).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?state=s1'),
    )
    expect(startBody).toEqual({ clientId: 'google-client-id', clientSecret: 'google-client-secret' })

    const message = new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'google-drive-authorization', refreshToken: 'google-refresh-1', account: 'owner@example.test' },
    })
    Object.defineProperty(message, 'source', { value: popup })
    window.dispatchEvent(message)

    expect(await screen.findByText('Authorized as owner@example.test')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & connect' }))

    await waitFor(() => {
      expect(createBody).toMatchObject({
        name: 'Google Drive',
        kind: 'google_drive',
        credentials: {
          clientId: 'google-client-id',
          clientSecret: 'google-client-secret',
          refreshToken: 'google-refresh-1',
        },
      })
    })
    open.mockRestore()
  })

  it('authorizes a OneDrive storage with Microsoft and picks its folder from the drive rather than pasting it', async () => {
    const created: StorageSummary = {
      id: '01950000-0000-7000-8000-000000000099',
      name: 'OneDrive',
      kind: 'onedrive',
      endpoint: 'https://graph.microsoft.com',
      bucket: 'me/drive',
      region: 'auto',
      prefix: 'Movies',
      directories: {},
      capacityBytes: null,
      forcePathStyle: true,
      playbackRoute: null,
      isDefault: true,
      isEnabled: true,
      credentialsConfigured: true,
      healthStatus: 'online',
      healthMessage: 'Connection check succeeded.',
      healthCheckedAt: now,
      createdAt: now,
      updatedAt: now,
    }
    let startBody: unknown = null
    const listed: unknown[] = []
    let createBody: Record<string, unknown> | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.post('/api/onedrive-authorizations', async ({ request }) => {
        startBody = await request.json()
        return HttpResponse.json(
          { authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=s1' },
          { status: 201 },
        )
      }),
      http.post('/api/storage-folder-listings', async ({ request }) => {
        listed.push(await request.json())
        return HttpResponse.json({
          items: [
            { name: 'Movies', locator: 'Movies' },
            { name: 'Shows', locator: 'Shows' },
          ],
        })
      }),
      http.post('/api/storages', async ({ request }) => {
        createBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(created, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () =>
        HttpResponse.json({ status: 'online', message: 'Connection check succeeded.', checkedAt: now }),
      ),
    )
    const popup = { closed: false, close: vi.fn(), location: { replace: vi.fn() } }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    renderApp('/admin/storages')
    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)
    fireEvent.click(await screen.findByRole('button', { name: /OneDrive/ }))
    fireEvent.change(screen.getByPlaceholderText('OAuth Client ID'), { target: { value: 'onedrive-client-id' } })
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))

    await waitFor(() =>
      expect(popup.location.replace).toHaveBeenCalledWith(
        'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=s1',
      ),
    )
    expect(startBody).toEqual({ clientId: 'onedrive-client-id' })

    const message = new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'onedrive-authorization', refreshToken: 'onedrive-refresh-1', account: 'owner@example.test' },
    })
    Object.defineProperty(message, 'source', { value: popup })
    window.dispatchEvent(message)

    expect(await screen.findByText('Authorized as owner@example.test')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: /Choose a folder/ }))

    fireEvent.click(await screen.findByRole('button', { name: 'Movies' }))
    expect(listed[0]).toMatchObject({
      kind: 'onedrive',
      bucket: 'me/drive',
      parent: '',
      credentials: { clientId: 'onedrive-client-id', refreshToken: 'onedrive-refresh-1' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Finish & connect' }))
    await waitFor(() => {
      expect(createBody).toMatchObject({
        kind: 'onedrive',
        prefix: 'Movies',
        credentials: { clientId: 'onedrive-client-id', refreshToken: 'onedrive-refresh-1' },
      })
    })
    open.mockRestore()
  })

  it('guides adding an Aliyun Drive storage: its app, a sign-in in a popup, its drive and a folder from it [spec: storages/add-guided]', async () => {
    const created: StorageSummary = {
      id: '01950000-0000-7000-8000-0000000000a1',
      name: '阿里云盘',
      kind: 'aliyundrive',
      endpoint: 'https://openapi.alipan.com',
      bucket: 'backup',
      region: 'auto',
      prefix: 'Movies',
      directories: {},
      capacityBytes: null,
      forcePathStyle: true,
      playbackRoute: null,
      isDefault: true,
      isEnabled: true,
      credentialsConfigured: true,
      healthStatus: 'online',
      healthMessage: 'Connection check succeeded.',
      healthCheckedAt: now,
      createdAt: now,
      updatedAt: now,
    }
    let startBody: unknown = null
    const listed: unknown[] = []
    let createBody: Record<string, unknown> | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.post('/api/aliyundrive-authorizations', async ({ request }) => {
        startBody = await request.json()
        return HttpResponse.json(
          { authorizationUrl: 'https://openapi.alipan.com/oauth/authorize?state=s1' },
          { status: 201 },
        )
      }),
      http.post('/api/storage-folder-listings', async ({ request }) => {
        listed.push(await request.json())
        return HttpResponse.json({ items: [{ name: 'Movies', locator: 'Movies' }] })
      }),
      http.post('/api/storages', async ({ request }) => {
        createBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(created, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () =>
        HttpResponse.json({ status: 'online', message: 'Connection check succeeded.', checkedAt: now }),
      ),
    )
    const popup = { closed: false, close: vi.fn(), location: { replace: vi.fn() } }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    renderApp('/admin/storages')
    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)
    fireEvent.click(await screen.findByRole('button', { name: /Aliyun Drive/ }))
    expect(screen.queryByText('How to create an Aliyun Drive open platform app')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Your own open platform app/ }))
    expect(screen.getByText('How to create an Aliyun Drive open platform app')).toBeInTheDocument()
    expect(screen.getByText(`${window.location.origin}/api/storages/aliyundrive/callback`)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))
    expect(open).not.toHaveBeenCalled()
    fireEvent.change(screen.getByPlaceholderText('OAuth Client ID'), { target: { value: 'alipan-app-id' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'alipan-app-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))
    await waitFor(() =>
      expect(popup.location.replace).toHaveBeenCalledWith('https://openapi.alipan.com/oauth/authorize?state=s1'),
    )
    expect(startBody).toEqual({ clientId: 'alipan-app-id', clientSecret: 'alipan-app-secret' })

    const message = new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'aliyundrive-authorization', authorization: 'sealed-grant', account: 'Owner' },
    })
    Object.defineProperty(message, 'source', { value: popup })
    window.dispatchEvent(message)
    expect(await screen.findByText('Authorized as Owner')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Advanced options' }))
    fireEvent.click(screen.getByRole('combobox', { name: 'Drive' }))
    const backup = await screen.findByRole('option', { name: 'Backup drive' })
    fireEvent.pointerDown(backup, { pointerType: 'mouse', button: 0 })
    fireEvent.click(backup, { detail: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: /Choose a folder/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Movies' }))
    expect(listed[0]).toMatchObject({
      kind: 'aliyundrive',
      bucket: 'backup',
      parent: '',
      credentials: { authorization: 'sealed-grant' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Finish & connect' }))
    await waitFor(() => {
      expect(createBody).toMatchObject({
        kind: 'aliyundrive',
        bucket: 'backup',
        prefix: 'Movies',
        credentials: { authorization: 'sealed-grant' },
      })
    })
    expect(JSON.stringify(createBody)).not.toContain('alipan-app-secret')
    open.mockRestore()
  })

  it('connects Aliyun Drive by a code scanned in the wizard, through the online API the form shows [spec: storages/add-guided]', async () => {
    const created: StorageSummary = {
      id: '01950000-0000-7000-8000-0000000000a3',
      name: '阿里云盘',
      kind: 'aliyundrive',
      endpoint: 'https://openapi.alipan.com',
      bucket: 'resource',
      region: 'auto',
      prefix: 'Airtrove',
      directories: {},
      capacityBytes: null,
      forcePathStyle: true,
      playbackRoute: null,
      isDefault: true,
      isEnabled: true,
      credentialsConfigured: true,
      healthStatus: 'online',
      healthMessage: 'Connection check succeeded.',
      healthCheckedAt: now,
      createdAt: now,
      updatedAt: now,
    }
    let scanBody: unknown = null
    const checks: unknown[] = []
    let confirm = () => {}
    const confirmed = new Promise<void>((resolve) => {
      confirm = resolve
    })
    let createBody: Record<string, unknown> | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
      ),
      http.post('/api/aliyundrive-scans', async ({ request }) => {
        scanBody = await request.json()
        return HttpResponse.json(
          { qrCodeUrl: 'https://openapi.alipan.com/oauth/qrcode/sid-1', scan: 'sealed-scan', expiresAt: now + 600_000 },
          { status: 201 },
        )
      }),
      http.post('/api/aliyundrive-scan-checks', async ({ request }) => {
        checks.push(await request.json())
        await confirmed
        return HttpResponse.json({ status: 'authorized', authorization: 'sealed-scan-grant', account: 'Owner' })
      }),
      http.post('/api/storages', async ({ request }) => {
        createBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(created, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () =>
        HttpResponse.json({ status: 'online', message: 'Connection check succeeded.', checkedAt: now }),
      ),
    )

    renderApp('/admin/storages')
    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)
    fireEvent.click(await screen.findByRole('button', { name: /Aliyun Drive/ }))
    expect(screen.getByDisplayValue('https://api.oplist.org')).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('OAuth Client ID')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show code' }))
    expect(await screen.findByRole('img', { name: 'Aliyun Drive sign-in code' })).toHaveAttribute(
      'src',
      'https://openapi.alipan.com/oauth/qrcode/sid-1',
    )
    expect(scanBody).toEqual({ relay: 'https://api.oplist.org' })
    confirm()
    expect(await screen.findByText('Authorized as Owner')).toBeInTheDocument()
    expect(checks).toEqual([{ scan: 'sealed-scan' }])

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & connect' }))
    await waitFor(() => {
      expect(createBody).toMatchObject({ kind: 'aliyundrive', credentials: { authorization: 'sealed-scan-grant' } })
    })
  })

  it('opens edit sheet with blank credential fields and sends merge-patch with If-Match', async () => {
    let patchMethod = ''
    let patchContentType = ''
    let patchIfMatch = ''
    let patchBody: Record<string, unknown> | null = null
    const target = sampleStorages[1]!

    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [target],
          pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.get(`/api/storages/${target.id}`, () =>
        HttpResponse.json(target, {
          headers: { ETag: `"storage-${target.id}-${target.updatedAt}"` },
        }),
      ),
      http.patch(`/api/storages/${target.id}`, async ({ request }) => {
        patchMethod = request.method
        patchContentType = request.headers.get('content-type') ?? ''
        patchIfMatch = request.headers.get('if-match') ?? ''
        patchBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(
          { ...target, name: String(patchBody.name ?? target.name), updatedAt: target.updatedAt + 1 },
          { headers: { ETag: `"storage-${target.id}-${target.updatedAt + 1}"` } },
        )
      }),
    )

    renderApp('/admin/storages')

    await openEditSheet('Personal ZPan')
    const nameInput = await screen.findByDisplayValue('Personal ZPan')
    expect(screen.getByRole('button', { name: /re-authorize|重新授权/i })).toBeTruthy()

    fireEvent.change(nameInput, { target: { value: 'Updated ZPan' } })
    fireEvent.click(screen.getByRole('button', { name: /save changes|保存更改/i }))

    await waitFor(() => {
      expect(patchMethod).toBe('PATCH')
      expect(patchContentType).toContain('application/merge-patch+json')
      expect(patchIfMatch).toBe(`"storage-${target.id}-${target.updatedAt}"`)
      expect(patchBody).toMatchObject({ name: 'Updated ZPan' })
      expect(patchBody).not.toHaveProperty('credentials')
    })
  })

  it('shows what fills each storage, marks a nearly full one and links to its unidentified files [spec: storages/capacity-by-kind]', async () => {
    const drive = sampleStorages[3]!
    server.use(
      ...storageExtras({
        usage: {
          storages: [
            {
              storageId: drive.id,
              totalBytes: TB,
              usedBytes: 944 * GB,
              byKind: { movie: 610 * GB, series: 250 * GB, music: 40 * GB, book: 4 * GB, unidentified: 20 * GB },
            },
            {
              storageId: sampleStorages[0]!.id,
              totalBytes: null,
              usedBytes: null,
              byKind: { movie: 3 * GB, series: 0, music: 0, book: 0, unidentified: 0 },
            },
          ],
          library: { movies: 3, series: 1, episodes: 8 },
        },
        scans: [
          {
            id: 'scan-1',
            storageId: drive.id,
            status: 'completed',
            addedCount: 128,
            updatedCount: 0,
            failedCount: 0,
            unidentifiedCount: 2,
            lastError: null,
            createdAt: new Date(now - 86_400_000).toISOString(),
            finishedAt: new Date(now - 86_400_000).toISOString(),
          },
          {
            id: 'scan-2',
            storageId: sampleStorages[0]!.id,
            status: 'completed',
            addedCount: 1204,
            updatedCount: 0,
            failedCount: 0,
            unidentifiedCount: 0,
            lastError: null,
            createdAt: new Date(now - 10 * 86_400_000).toISOString(),
            finishedAt: new Date(now - 10 * 86_400_000).toISOString(),
          },
        ],
        files: [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv')],
      }),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [sampleStorages[0], drive],
          pagination: { page: 1, pageSize: 50, totalItems: 2, totalPages: 1 },
        }),
      ),
    )

    renderApp('/admin/storages')

    const card = await screen.findByRole('article', { name: 'Media OneDrive' })
    expect(await within(card).findByText('Nearly full')).toBeInTheDocument()
    expect(within(card).getByText('/ 1 TB', { exact: false })).toBeInTheDocument()
    expect(
      within(card).getByRole('img', {
        name: 'Films 610 GB, Series 250 GB, Music 40 GB, Books 4 GB, Unidentified 20 GB, Other 20 GB',
      }),
    ).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: '2 not identified' })).toHaveAttribute(
      'href',
      `/admin/storages?match=1&storage=${drive.id}`,
    )
    const bucket = screen.getByRole('article', { name: 'Primary S3' })
    expect(within(bucket).getByRole('img', { name: 'Films 3 GB' })).toBeInTheDocument()
    expect(within(bucket).queryByText('Nearly full')).not.toBeInTheDocument()
    expect(within(bucket).getByText(`Last scanned ${dayjs(now - 10 * 86_400_000).format('MMM D')}`)).toBeInTheDocument()

    fireEvent.click((await openStorageMenu('Media OneDrive')).getByRole('menuitem', { name: 'Scan details' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Scan of Media OneDrive' }))
    expect(dialog.getByText('Added 128 · Unidentified 2')).toBeInTheDocument()
  })

  it('shows the account apart from the folder, and the folder as one plain path [spec: storages/capacity-by-kind]', async () => {
    const drive: StorageSummary = { ...sampleStorages[2]!, folderPath: 'bolab / media' }
    server.use(...storagesApi([drive], { usage: usageReport([usageEntry(drive.id, { name: 'Tester', tier: 'vip' })]) }))
    renderApp('/admin/storages')
    const card = within(await screen.findByRole('article', { name: drive.name }))
    expect(await card.findByText('Tester')).toBeInTheDocument()
    expect(card.getByText('VIP')).toBeInTheDocument()
    expect(card.getByText('/bolab/media')).toBeInTheDocument()
  })

  it('shows on the card whether a drive plays directly or through a relay, and opens its lines [spec: cloud-drives/playback-line-tested]', async () => {
    const relayed: StorageSummary = {
      ...driveStorage('01950000-0000-7000-8000-00000000000b', '123 Pan', '123pan'),
      playbackRoute: 'apac-se',
      cookieCloud: true,
    }
    server.use(...storagesApi([sampleStorages[0]!, relayed]))
    renderApp('/admin/storages')
    const direct = within(await screen.findByRole('article', { name: 'Primary S3' }))
    expect(direct.getByRole('img', { name: 'Playback line: Directly from the drive' })).toBeInTheDocument()
    const card = within(screen.getByRole('article', { name: '123 Pan' }))
    fireEvent.click(card.getByRole('button', { name: 'Playback line: Through Southeast Asia' }))
    const lines = within(await screen.findByRole('dialog', { name: 'Playback line' }))
    expect(lines.getByRole('radio', { name: /Southeast Asia/ })).toBeChecked()
    expect(lines.queryByRole('radio', { name: /Directly/ })).not.toBeInTheDocument()
  })

  it('marks a storage over its quota [spec: storages/capacity-by-kind]', async () => {
    const drive = sampleStorages[2]!
    const usage = usageReport([{ ...usageEntry(drive.id), totalBytes: 15 * GB, usedBytes: 570 * GB }])
    server.use(...storagesApi([drive], { usage }))
    renderApp('/admin/storages')
    const card = within(await screen.findByRole('article', { name: drive.name }))
    expect(await card.findByText('Over quota')).toBeInTheDocument()
  })

  it('pairs each unidentified file with the guesses, and matches or skips it [spec: library/match-workspace]', async () => {
    const drive = sampleStorages[3]!
    let files = [
      scanFile('f1', 'Zone.of.Interest.2023.mkv', {
        guessed: true,
        media: {
          width: 1920,
          height: 800,
          durationSeconds: 7500,
          videoCodec: 'H264',
          audioCodec: 'DTS',
          audioChannels: 6,
        },
      }),
      scanFile('f2', 'S01E03.1080p.mkv', {
        path: 'Movies/Severance/S01E03.1080p.mkv',
        guessed: true,
        collectionType: 'tvshows',
        guess: { title: 'Severance', creator: null, year: null, seasonNumber: 1, episodeNumber: 3 },
      }),
      scanFile('f3', 'VTS_01_1.VOB', {
        guess: { title: 'VTS 01 1', creator: null, year: null, seasonNumber: null, episodeNumber: null },
      }),
    ]
    const candidates: Record<string, StorageScanFileCandidate[]> = {
      f1: [
        { kind: 'video', media: media(467244, 'The Zone of Interest'), reason: 'title_and_year', best: true },
        { kind: 'video', media: media(915935, 'Anatomy of a Fall'), reason: 'year', best: false },
      ],
      f2: [{ kind: 'video', media: media(95396, 'Severance', 'tv'), reason: 'title', best: true }],
      f3: [],
    }
    const matched: unknown[] = []
    const skipped: string[] = []
    server.use(
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [drive], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get('/api/storage-usage', () =>
        HttpResponse.json({ storages: [], library: { movies: 0, series: 0, episodes: 0 } }),
      ),
      http.get('/api/storage-scans', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/api/storage-scan-files', () => HttpResponse.json({ ...paged({ items: files }), countsByStorage: {} })),
      http.get('/api/storage-scan-files/:id/candidates', ({ params }) =>
        HttpResponse.json({ items: candidates[String(params.id)] ?? [] }),
      ),
      http.put('/api/storage-scan-files/:id/match', async ({ params, request }) => {
        matched.push({ id: params.id, body: await request.json() })
        files = files.filter((file) => file.id !== params.id)
        return HttpResponse.json({ ...scanFile(String(params.id), 'x'), status: 'matched' })
      }),
      http.put('/api/storage-scan-files/:id/skip', ({ params }) => {
        skipped.push(String(params.id))
        files = files.filter((file) => file.id !== params.id)
        return HttpResponse.json({ ...scanFile(String(params.id), 'x'), status: 'skipped' })
      }),
      http.get('/api/catalog/items', () => HttpResponse.json({ items: [media(1, 'Concert Film')] })),
      http.get('/api/library-titles', () => HttpResponse.json(paged({ items: [], genres: [] }))),
    )

    renderApp(`/admin/storages?match=1&storage=${drive.id}`)

    expect(await screen.findByRole('heading', { level: 1, name: 'Match' })).toBeInTheDocument()
    expect(await screen.findByText('Media OneDrive · scanned yesterday · 3 unidentified files')).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Unidentified files' })
    const rows = within(list).getAllByRole('button')
    expect(rows.map((button) => button.querySelector('code')?.textContent)).toEqual([
      'Zone.of.Interest.2023.mkv',
      'S01E03.1080p.mkv',
      'VTS_01_1.VOB',
    ])
    expect(rows.map((row) => within(row).queryByText('Has a guess') !== null)).toEqual([true, true, false])
    expect(within(rows[1] as HTMLElement).getByText('/Movies/Severance')).toBeInTheDocument()

    const panel = await screen.findByRole('region', { name: 'Zone.of.Interest.2023.mkv' })
    const best = await within(panel).findByRole('button', { name: /The Zone of Interest/ })
    expect(best).toHaveAttribute('aria-pressed', 'true')
    expect(within(best).getByText('Title and year match')).toBeInTheDocument()
    expect(best.querySelector('img')).toHaveAttribute('src', 'https://image.tmdb.org/t/p/w342/467244.jpg')
    expect(within(panel).getByRole('button', { name: /Anatomy of a Fall/ })).toHaveTextContent(
      'A film from the same year',
    )
    expect(within(panel).getByText('/Movies/Zone.of.Interest.2023.mkv')).toBeInTheDocument()
    expect(within(panel).getByText('2 GB · 1920×800 · H264 · DTS 5.1 · 2 h 5 min')).toBeInTheDocument()
    expect(within(panel).getByLabelText('Search for a title')).toHaveValue('The Zone of Interest')
    expect(within(panel).queryByRole('button', { name: 'Search' })).not.toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Match and add · next' }))

    await waitFor(() => expect(matched).toEqual([{ id: 'f1', body: { kind: 'movie', tmdbId: 467244 } }]))
    const episode = await screen.findByRole('region', { name: 'S01E03.1080p.mkv' })
    const severance = await within(episode).findByRole('button', { name: /Severance/ })
    expect(severance).toHaveAttribute('aria-pressed', 'true')
    expect(severance).toHaveTextContent('The folder is named Severance')
    expect(within(episode).getByLabelText('Season')).toHaveValue(1)
    fireEvent.change(within(episode).getByLabelText('Episode'), { target: { value: '4' } })
    fireEvent.click(within(episode).getByRole('button', { name: 'Match and add · next' }))
    await waitFor(() =>
      expect(matched[1]).toEqual({ id: 'f2', body: { kind: 'tv', tmdbId: 95396, seasonNumber: 1, episodeNumber: 4 } }),
    )

    const dvd = await screen.findByRole('region', { name: 'VTS_01_1.VOB' })
    expect(await within(dvd).findByText('No guesses. Try searching for the title.')).toBeInTheDocument()
    expect(within(dvd).getByRole('button', { name: 'Match and add · next' })).toBeDisabled()
    const box = within(dvd).getByLabelText('Search for a title')
    expect(box).toHaveValue('VTS 01 1')
    fireEvent.submit(box)
    expect(await within(dvd).findByRole('button', { name: /Concert Film/ })).toBeInTheDocument()
    fireEvent.click(within(dvd).getByRole('button', { name: 'Skip this file' }))
    await waitFor(() => expect(skipped).toEqual(['f3']))
    expect(await screen.findByText('No files wait for a match')).toBeInTheDocument()
  })

  it('matches an album track to an album and a book to a book [spec: library/match-workspace]', async () => {
    const drive = sampleStorages[3]!
    let files = [
      scanFile('t1', '01 Airbag.flac', {
        path: 'Music/Radiohead/OK Computer/01 Airbag.flac',
        collectionType: 'music',
        guessed: true,
        guess: { title: 'OK Computer', creator: 'Radiohead', year: null, seasonNumber: null, episodeNumber: null },
      }),
      scanFile('b1', 'Dune.epub', {
        path: 'Books/Dune.epub',
        collectionType: 'books',
        guess: { title: 'Dune', creator: null, year: null, seasonNumber: null, episodeNumber: null },
      }),
    ]
    const album = {
      mediaKey: 'musicbrainz:release-group:b1392450-e666-3926-a536-22c65f834433',
      releaseGroupMbid: 'b1392450-e666-3926-a536-22c65f834433',
      title: 'OK Computer',
      artist: 'Radiohead',
      artists: [],
      releaseYear: '1997',
      coverArt: {
        frontUrl: null,
        frontThumbnailUrl: 'https://covers.example.test/ok.jpg',
        backUrl: null,
        backThumbnailUrl: null,
      },
    }
    const dune = {
      mediaKey: 'openlibrary:work:OL893415W',
      title: 'Dune',
      authors: ['Frank Herbert'],
      languages: [],
      firstPublishYear: 1965,
      coverUrl: null,
      isbnCandidates: [],
      editionKeys: [],
      aliases: [],
    }
    const matched: unknown[] = []
    server.use(
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [drive], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get('/api/storage-usage', () =>
        HttpResponse.json({ storages: [], library: { movies: 0, series: 0, episodes: 0 } }),
      ),
      http.get('/api/storage-scans', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/api/storage-scan-files', () => HttpResponse.json({ ...paged({ items: files }), countsByStorage: {} })),
      http.get('/api/storage-scan-files/:id/candidates', ({ params }) =>
        HttpResponse.json({
          items: params.id === 't1' ? [{ kind: 'album', album, reason: 'title_and_creator', best: true }] : [],
        }),
      ),
      http.put('/api/storage-scan-files/:id/match', async ({ params, request }) => {
        matched.push({ id: params.id, body: await request.json() })
        files = files.filter((file) => file.id !== params.id)
        return HttpResponse.json({ ...scanFile(String(params.id), 'x'), status: 'matched' })
      }),
      http.get('/api/catalog/books', () => HttpResponse.json(paged({ items: [dune] }))),
      http.get('/api/library-titles', () => HttpResponse.json(paged({ items: [], genres: [] }))),
    )

    renderApp(`/admin/storages?match=1&storage=${drive.id}`)

    const track = await screen.findByRole('region', { name: '01 Airbag.flac' })
    const best = await within(track).findByRole('button', { name: /OK Computer/ })
    expect(best).toHaveAttribute('aria-pressed', 'true')
    expect(best).toHaveTextContent('Radiohead · 1997')
    expect(best).toHaveTextContent('Album and artist match')
    expect(best.querySelector('img')).toHaveAttribute('src', 'https://covers.example.test/ok.jpg')
    expect(
      within(track).getByText('The other unidentified tracks in this folder are matched to the same album.'),
    ).toBeInTheDocument()
    fireEvent.click(within(track).getByRole('button', { name: 'Match and add · next' }))
    await waitFor(() => expect(matched).toEqual([{ id: 't1', body: { kind: 'album', mediaKey: album.mediaKey } }]))

    const ebook = await screen.findByRole('region', { name: 'Dune.epub' })
    expect(await within(ebook).findByText('No guesses. Try searching for the title.')).toBeInTheDocument()
    const box = within(ebook).getByLabelText('Search for a title or author')
    expect(box).toHaveValue('Dune')
    fireEvent.submit(box)
    fireEvent.click(await within(ebook).findByRole('button', { name: /Dune/ }))
    fireEvent.click(within(ebook).getByRole('button', { name: 'Match and add · next' }))
    await waitFor(() => expect(matched[1]).toEqual({ id: 'b1', body: { kind: 'book', mediaKey: dune.mediaKey } }))
  })

  it('opens the match file named in the address and marks its row current', async () => {
    const drive = sampleStorages[3]!
    serveMatchWorkspace(drive, [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv'), scanFile('f3', 'c.mkv')])
    renderApp(`/admin/storages?match=1&storage=${drive.id}&file=f2`)

    expect(await screen.findByRole('region', { name: 'b.mkv' })).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Unidentified files' })
    const rows = within(list).getAllByRole('button')
    expect(rows.find((row) => row.querySelector('code')?.textContent === 'b.mkv')).toHaveAttribute(
      'aria-current',
      'true',
    )
    expect(rows.find((row) => row.querySelector('code')?.textContent === 'a.mkv')).not.toHaveAttribute('aria-current')
  })

  it('writes the chosen match file to the address and keeps the workspace entry in history', async () => {
    const drive = sampleStorages[3]!
    serveMatchWorkspace(drive, [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv'), scanFile('f3', 'c.mkv')])
    const { router } = renderApp('/admin/storages')
    await act(() => router.navigate(`/admin/storages?match=1&storage=${drive.id}&file=f2`))

    const list = await screen.findByRole('list', { name: 'Unidentified files' })
    const rows = within(list).getAllByRole('button')
    fireEvent.click(rows.find((row) => row.querySelector('code')?.textContent === 'c.mkv') as HTMLElement)
    await waitFor(() => {
      const params = new URLSearchParams(router.state.location.search)
      expect(params.get('file')).toBe('f3')
      expect(params.get('match')).toBe('1')
      expect(params.get('storage')).toBe(drive.id)
    })
    expect(await screen.findByRole('region', { name: 'c.mkv' })).toBeInTheDocument()
    await act(() => router.navigate(-1))
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/storages'))
    expect(new URLSearchParams(router.state.location.search).get('match')).toBeNull()
  })

  it('opens the first match file when the address names a file that is gone', async () => {
    const drive = sampleStorages[3]!
    serveMatchWorkspace(drive, [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv')])
    renderApp(`/admin/storages?match=1&storage=${drive.id}&file=gone`)

    expect(await screen.findByRole('region', { name: 'a.mkv' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('opens the next match file and shows the skip toast before the list reloads [spec: library/match-workspace]', async () => {
    const drive = sampleStorages[3]!
    serveMatchWorkspace(drive, [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv'), scanFile('f3', 'c.mkv')], {
      usageDelayMs: 300,
    })
    const { router } = renderApp(`/admin/storages?match=1&storage=${drive.id}&file=f2`)

    const panel = await screen.findByRole('region', { name: 'b.mkv' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Skip this file' }))
    expect(await screen.findByRole('region', { name: 'c.mkv' })).toBeInTheDocument()
    expect(await screen.findByText('Skipped. Later scans will not offer it again.')).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('file')).toBe('f3')
    const list = screen.getByRole('list', { name: 'Unidentified files' })
    await waitFor(() => expect(within(list).queryByRole('button', { name: /b\.mkv/ })).toBeNull())
    expect(await screen.findByRole('region', { name: 'c.mkv' })).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('file')).toBe('f3')
  })

  it('opens the previous match file when the last file is skipped', async () => {
    const drive = sampleStorages[3]!
    serveMatchWorkspace(drive, [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv'), scanFile('f3', 'c.mkv')])
    const { router } = renderApp(`/admin/storages?match=1&storage=${drive.id}&file=f3`)

    const panel = await screen.findByRole('region', { name: 'c.mkv' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Skip this file' }))
    expect(await screen.findByRole('region', { name: 'b.mkv' })).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('file')).toBe('f2')
  })

  it('skips the last match file to no files and sends no second skip before the list reloads', async () => {
    const drive = sampleStorages[3]!
    let holdReload = false
    let releaseReload!: () => void
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve
    })
    const { skipped } = serveMatchWorkspace(drive, [scanFile('f3', 'VTS_01_1.VOB')], {
      filesDelay: () => (holdReload ? reloadGate : undefined),
    })
    const { router } = renderApp(`/admin/storages?match=1&storage=${drive.id}&file=f3`)

    const panel = await screen.findByRole('region', { name: 'VTS_01_1.VOB' })
    const skipButton = within(panel).getByRole('button', { name: 'Skip this file' })
    holdReload = true
    fireEvent.click(skipButton)
    await waitFor(() => expect(skipButton).toBeDisabled())
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).has('file')).toBe(false))
    fireEvent.click(skipButton)
    expect(skipped).toEqual(['f3'])
    await act(async () => {
      releaseReload()
    })
    expect(await screen.findByText('No files wait for a match')).toBeInTheDocument()
    expect(skipped).toEqual(['f3'])
  })

  it('keeps the match file open and enabled when a skip fails', async () => {
    const drive = sampleStorages[3]!
    const { skipped } = serveMatchWorkspace(
      drive,
      [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv'), scanFile('f3', 'c.mkv')],
      {
        onSkip: (id) => (id === 'f2' ? HttpResponse.json({ detail: 'The skip failed.' }, { status: 500 }) : null),
      },
    )
    const { router } = renderApp(`/admin/storages?match=1&storage=${drive.id}&file=f2`)

    const panel = await screen.findByRole('region', { name: 'b.mkv' })
    const skipButton = within(panel).getByRole('button', { name: 'Skip this file' })
    fireEvent.click(skipButton)
    expect(await screen.findByText('The skip failed.')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'b.mkv' })).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('file')).toBe('f2')
    await waitFor(() => expect(skipButton).toBeEnabled())
    expect(skipped).toEqual(['f2'])
  })

  it('keeps the match file picked while a skip is pending when that skip finishes', async () => {
    const drive = sampleStorages[3]!
    let releaseSkip!: () => void
    const skipGate = new Promise<void>((resolve) => {
      releaseSkip = resolve
    })
    const { skipped } = serveMatchWorkspace(
      drive,
      [scanFile('f1', 'a.mkv'), scanFile('f2', 'b.mkv'), scanFile('f3', 'c.mkv')],
      {
        onSkip: async (id) => {
          if (id === 'f2') await skipGate
          return null
        },
      },
    )
    const { router } = renderApp(`/admin/storages?match=1&storage=${drive.id}&file=f2`)

    const panel = await screen.findByRole('region', { name: 'b.mkv' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Skip this file' }))
    await waitFor(() => expect(skipped).toEqual(['f2']))
    const list = screen.getByRole('list', { name: 'Unidentified files' })
    fireEvent.click(within(list).getByRole('button', { name: /a\.mkv/ }))
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).get('file')).toBe('f1'))
    await act(async () => {
      releaseSkip()
    })
    await waitFor(() => expect(within(list).queryByRole('button', { name: /b\.mkv/ })).toBeNull())
    expect(await screen.findByRole('region', { name: 'a.mkv' })).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('file')).toBe('f1')
  })

  it('opens the next book file and names it in the address after a skip [spec: library/match-workspace]', async () => {
    const drive = sampleStorages[3]!
    const book = (id: string, name: string) =>
      scanFile(id, name, {
        path: `Books/${name}`,
        collectionType: 'books',
        guess: { title: name, creator: null, year: null, seasonNumber: null, episodeNumber: null },
      })
    serveMatchWorkspace(drive, [book('b1', 'One.epub'), book('b2', 'Two.epub'), book('b3', 'Three.epub')], {
      usageDelayMs: 300,
    })
    const { router } = renderApp(`/admin/storages?match=1&storage=${drive.id}&file=b2`)

    const panel = await screen.findByRole('region', { name: 'Two.epub' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Skip this file' }))
    expect(await screen.findByRole('region', { name: 'Three.epub' })).toBeInTheDocument()
    expect(await screen.findByText('Skipped. Later scans will not offer it again.')).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('file')).toBe('b3')
    const list = screen.getByRole('list', { name: 'Unidentified files' })
    await waitFor(() => expect(within(list).queryByRole('button', { name: /Two\.epub/ })).toBeNull())
    expect(await screen.findByRole('region', { name: 'Three.epub' })).toBeInTheDocument()
  })

  it('guides adding a Cloudflare R2 storage through provider, credentials, location, and scan prompt [spec: storages/add-guided]', async () => {
    let createdBody: Record<string, unknown> | null = null
    let healthChecked = false
    const created: StorageSummary = {
      id: '01950000-0000-7000-8000-000000000099',
      name: 'Cloudflare R2',
      kind: 's3',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'media-bucket',
      region: 'auto',
      prefix: 'Airtrove',
      directories: {},
      capacityBytes: null,
      forcePathStyle: true,
      playbackRoute: null,
      isDefault: true,
      isEnabled: true,
      credentialsConfigured: true,
      healthStatus: 'unknown',
      healthMessage: null,
      healthCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    }

    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [],
          pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 },
        }),
      ),
      http.post('/api/storages', async ({ request }) => {
        createdBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(created, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () => {
        healthChecked = true
        return HttpResponse.json({ status: 'online', message: 'OK', checkedAt: Date.now() })
      }),
    )

    renderApp('/admin/storages')

    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)

    fireEvent.click(await screen.findByRole('button', { name: /Cloudflare R2/ }))

    fireEvent.change(screen.getByPlaceholderText('a1b2c3d4e5f6...'), { target: { value: 'acc123' } })
    fireEvent.change(screen.getByPlaceholderText('airtrove-media'), { target: { value: 'media-bucket' } })
    fireEvent.change(screen.getByPlaceholderText('AKIA...'), { target: { value: 'r2-key' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'r2-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByText('This is your first storage and will be set as the default destination.'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Finish & connect' }))

    await waitFor(() => {
      expect(createdBody).toMatchObject({
        name: 'Cloudflare R2',
        kind: 's3',
        endpoint: 'https://acc123.r2.cloudflarestorage.com',
        bucket: 'media-bucket',
        region: 'auto',
        prefix: 'Airtrove',
        forcePathStyle: true,
        isDefault: true,
        credentials: { accessKeyId: 'r2-key', secretAccessKey: 'r2-secret' },
      })
      expect(healthChecked).toBe(true)
    })

    expect(await screen.findByText('"Cloudflare R2" added')).toBeInTheDocument()
    const scanBodies: unknown[] = []
    server.use(
      http.post('/api/storage-scans', async ({ request }) => {
        const body = await request.json()
        scanBodies.push(body)
        return HttpResponse.json(
          {
            id: 'scan-created',
            storageId: created.id,
            status: 'queued',
            addedCount: 0,
            updatedCount: 0,
            failedCount: 0,
            unidentifiedCount: 0,
            lastError: null,
            createdAt: new Date().toISOString(),
            finishedAt: null,
          },
          { status: 201 },
        )
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Scan now' }))
    await waitFor(() => expect(scanBodies).toEqual([{ storageId: created.id }]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows the failed connection test with the problem the storage reported [spec: storages/test-connection-shown]', async () => {
    let testedBody: Record<string, unknown> | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [],
          pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 },
        }),
      ),
      http.post('/api/storage-tests', async ({ request }) => {
        testedBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(
          {
            type: 'https://app.example/api/problems/storage-unavailable',
            title: 'The storage is unavailable',
            status: 502,
            detail: 'Access denied: the access key, secret, or endpoint was refused.',
            instance: 'urn:request:test',
          },
          { status: 502 },
        )
      }),
    )

    renderApp('/admin/storages')
    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)
    fireEvent.click(await screen.findByRole('button', { name: /Cloudflare R2/ }))

    fireEvent.change(screen.getByPlaceholderText('a1b2c3d4e5f6...'), { target: { value: 'acc123' } })
    fireEvent.change(screen.getByPlaceholderText('airtrove-media'), { target: { value: 'media-bucket' } })
    fireEvent.change(screen.getByPlaceholderText('AKIA...'), { target: { value: 'wrong-key' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'wrong-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    expect(
      await screen.findByText('Access denied: the access key, secret, or endpoint was refused.'),
    ).toBeInTheDocument()
    expect(testedBody).toMatchObject({
      kind: 's3',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'media-bucket',
      credentials: { accessKeyId: 'wrong-key', secretAccessKey: 'wrong-secret' },
    })
  })

  it('starts a storage scan in one click from the card and shows progress', async () => {
    const drive = sampleStorages[3]!
    const scanBodies: unknown[] = []
    let scans: StorageScan[] = []
    server.use(
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [drive], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get('/api/storage-scans', () =>
        HttpResponse.json({
          items: scans,
          pagination: { page: 1, pageSize: 20, totalItems: scans.length, totalPages: scans.length ? 1 : 0 },
        }),
      ),
      http.post('/api/storage-scans', async ({ request }) => {
        const body = await request.json()
        scanBodies.push(body)
        const queued: StorageScan = {
          id: 'scan-9',
          storageId: drive.id,
          status: 'running',
          addedCount: 0,
          updatedCount: 0,
          failedCount: 0,
          unidentifiedCount: 0,
          lastError: null,
          createdAt: new Date(now).toISOString(),
          finishedAt: null,
        }
        scans = [queued]
        return HttpResponse.json(queued, { status: 201 })
      }),
      ...storageExtras(),
    )

    renderApp('/admin/storages')
    const card = await screen.findByRole('article', { name: 'Media OneDrive' })
    fireEvent.click(within(card).getByRole('button', { name: 'Scan' }))

    await waitFor(() => expect(scanBodies).toEqual([{ storageId: drive.id }]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await within(card).findByText('Scanning…')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'View progress' })).toBeEnabled()
  })

  it('shows full rescan progress and stops before the next batch without losing the result [spec: library/scan-progress]', async () => {
    const drive = sampleStorages[1]!
    const scan: StorageScan = {
      id: 'scan-full',
      storageId: drive.id,
      mode: 'full',
      status: 'running',
      processedCount: 1234,
      skippedCount: 0,
      addedCount: 1200,
      updatedCount: 29,
      unidentifiedCount: 4,
      failedCount: 1,
      pendingFolders: 9,
      foldersVisited: 37,
      currentFolder: 'Movies/2026',
      lastError: null,
      createdAt: new Date(now - 65_000).toISOString(),
      finishedAt: null,
    }
    const scans: StorageScan[] = []
    const requests: unknown[] = []
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      ...storageExtras({ scans }),
      http.get('/api/storages', () => HttpResponse.json(paged({ items: [drive] }))),
      http.post('/api/storage-scans', async ({ request }) => {
        requests.push(await request.json())
        scans.push(scan)
        return HttpResponse.json(scan, { status: 201 })
      }),
      http.delete('/api/storage-scans/:id', ({ params }) => {
        requests.push(params.id)
        scan.cancelRequested = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { queryClient } = renderApp('/admin/storages')
    fireEvent.click((await openStorageMenu(drive.name)).getByRole('menuitem', { name: 'Full rescan' }))
    const row = within(screen.getByRole('article', { name: drive.name }))
    fireEvent.click(await row.findByRole('button', { name: 'View progress' }))
    const card = within(await screen.findByRole('dialog', { name: `Scan of ${drive.name}` }))
    expect(await card.findByText('Movies/2026')).toBeVisible()
    expect(requests).toEqual([{ storageId: drive.id, mode: 'full' }])
    expect(card.getByText('Full rescan')).toBeVisible()
    expect(card.getByText(/^Elapsed /)).toBeVisible()
    expect(card.queryByRole('progressbar')).toBeNull()
    expect(card.queryByText(/%/)).toBeNull()
    for (const [label, value] of Object.entries({
      Processed: '1,234',
      Skipped: '0',
      Added: '1,200',
      Updated: '29',
      Unidentified: '4',
      Failed: '1',
      'Folders pending': '9',
      'Folders visited': '37',
    })) {
      expect(card.getByText(label).nextElementSibling).toHaveTextContent(value)
    }
    const cancel = card.getByRole('button', { name: 'Cancel scan' })
    expect(cancel).toHaveAccessibleDescription(/before the next batch.*stay in the library/)
    fireEvent.click(cancel)
    expect(await card.findByText('Stopping before the next batch')).toBeVisible()
    expect(requests.at(-1)).toBe(scan.id)
    expect(card.getByRole('button', { name: 'Cancelling…' })).toBeDisabled()
    scan.status = 'cancelled'
    scan.finishedAt = new Date(now).toISOString()
    const live = createLiveEventHandler(queryClient)
    await act(() => live.resync())
    expect(await card.findByText(/^Cancelled · Added 1,200/)).toBeVisible()
    expect(card.getByText('Elapsed 1:05')).toBeVisible()
    expect(card.getByText('1,200')).toBeVisible()
    expect(row.getByText('Scan', { selector: 'button' })).toBeInTheDocument()
    expect(card.queryByRole('button', { name: 'Cancelling…' })).toBeNull()
    live.dispose()
  })

  it('allows cancelling a new scan even if the previous cancellation was still visible [spec: library/scan-progress]', async () => {
    const drive = sampleStorages[0]!
    const scan: StorageScan = {
      id: 'old',
      storageId: drive.id,
      status: 'queued',
      addedCount: 0,
      updatedCount: 0,
      failedCount: 0,
      unidentifiedCount: 0,
      lastError: null,
      createdAt: new Date(now).toISOString(),
      finishedAt: null,
    }
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      ...storageExtras({ scans: [scan] }),
      http.get('/api/storages', () => HttpResponse.json(paged({ items: [drive] }))),
      http.delete('/api/storage-scans/old', () => {
        scan.cancelRequested = true
        return new HttpResponse(null, { status: 204 })
      }),
      http.delete('/api/storage-scans/new', () => new HttpResponse(null, { status: 409 })),
    )
    const { queryClient } = renderApp('/admin/storages')
    fireEvent.click(await screen.findByRole('button', { name: 'View progress' }))
    expect(await within(await screen.findByRole('dialog')).findByText('Waiting to scan…')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' }))
    expect(await within(screen.getByRole('dialog')).findByText('Stopping before the next batch')).toBeVisible()
    scan.id = 'new'
    scan.cancelRequested = false
    const live = createLiveEventHandler(queryClient)
    await act(() => live.resync())
    const cancel = await screen.findByRole('button', { name: 'Cancel scan' })
    expect(cancel).toBeEnabled()
    fireEvent.click(cancel)
    expect(await screen.findByText('Could not cancel the scan. Try again.')).toBeVisible()
    expect(cancel).toBeEnabled()
    live.dispose()
  })

  it('polls while disconnected and refreshes totals as each scan finishes [spec: library/scan-progress]', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ now, toFake: ['Date', 'setInterval', 'clearInterval'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const first = sampleStorages[0]!
    const second = sampleStorages[2]!
    const scans: StorageScan[] = [first, second].map((storage) => ({
      id: storage.id,
      storageId: storage.id,
      status: 'running',
      mode: 'incremental',
      strategy: 'changes',
      processedCount: 2,
      skippedCount: 2,
      addedCount: 0,
      updatedCount: 0,
      failedCount: 0,
      unidentifiedCount: 0,
      createdAt: new Date(now).toISOString(),
      finishedAt: null,
      lastError: null,
    }))
    const usage = vi.fn(() => HttpResponse.json({ storages: [], library: { movies: 0, series: 0, episodes: 0 } }))
    const files = vi.fn(() =>
      HttpResponse.json({
        ...paged({ items: [] }),
        countsByStorage: { [first.id]: scans[0]?.unidentifiedCount },
      }),
    )
    server.use(
      http.get('/api/storages', () => HttpResponse.json(paged({ items: [first, second] }))),
      http.get('/api/storage-usage', usage),
      http.get('/api/storage-scan-files', files),
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      ...storageExtras({ scans }),
    )
    const { queryClient } = renderApp('/admin/storages')
    const live = createLiveEventHandler(queryClient)
    const row = within(await screen.findByRole('article', { name: first.name }))
    fireEvent.click(await row.findByRole('button', { name: 'View progress' }))
    const card = within(await screen.findByRole('dialog', { name: `Scan of ${first.name}` }))
    expect(await card.findByText('Incremental scan')).toBeVisible()
    expect(card.getByText('Drive change log')).toBeVisible()
    expect(card.queryByText('Last folder')).toBeNull()
    expect(card.queryByText('Folders pending')).toBeNull()
    expect(card.getByText('Skipped').nextElementSibling).toHaveTextContent('2')
    expect(card.getByText('Elapsed 0:00')).toBeVisible()
    scans[0]!.processedCount = 3
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(await card.findByText('3')).toBeVisible()
    expect(card.getByText('Elapsed 0:03')).toBeVisible()
    expect(usage).toHaveBeenCalledTimes(1)
    expect(files).toHaveBeenCalledTimes(1)

    Object.assign(scans[0]!, { status: 'completed', unidentifiedCount: 1, finishedAt: new Date(now).toISOString() })
    await act(() => live.resync())
    expect(await row.findByText('1 not identified')).toBeInTheDocument()
    expect(card.queryByRole('button', { name: 'Cancel scan' })).toBeNull()
    expect(usage).toHaveBeenCalledTimes(2)
    expect(files).toHaveBeenCalledTimes(2)
    live.dispose()
  })

  it('imports an rclone section and pre-fills credentials in the drawer [spec: storages/rclone-import]', async () => {
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [],
          pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 },
        }),
      ),
    )

    renderApp('/admin/storages')

    const addButtons = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(addButtons[0]!)

    fireEvent.click(await screen.findByRole('button', { name: /Import from rclone config/i }))
    const textarea = screen.getByRole('textbox')
    fireEvent.change(textarea, {
      target: {
        value:
          '[my-oss]\ntype = s3\nprovider = Alibaba\nendpoint = https://oss-cn-shanghai.aliyuncs.com\naccess_key_id = oss-ak\nsecret_access_key = oss-sk\nbucket = films',
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Parse & continue' }))

    expect(await screen.findByText('Pre-filled from rclone remote "my-oss"')).toBeInTheDocument()
    expect(screen.getByDisplayValue('films')).toBeInTheDocument()
    expect(screen.getByDisplayValue('oss-ak')).toBeInTheDocument()
  })

  it('allows setting, updating, clearing, and displaying capacity limit on S3 storages', async () => {
    const s3WithLimit: StorageSummary = {
      ...sampleStorages[0]!,
      capacityBytes: TB,
    }
    const patchBodies: Array<Record<string, unknown>> = []
    let current = s3WithLimit

    server.use(
      ...storageExtras({
        usage: {
          storages: [
            {
              storageId: s3WithLimit.id,
              totalBytes: TB,
              usedBytes: 944 * GB,
              byKind: { movie: 620 * GB, series: 300 * GB, music: 0, book: 0, unidentified: 0 },
            },
          ],
          library: { movies: 12, series: 4, episodes: 40 },
        },
      }),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [current],
          pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.get(`/api/storages/${s3WithLimit.id}`, () =>
        HttpResponse.json(current, { headers: { ETag: `"storage-${current.id}-${current.updatedAt}"` } }),
      ),
      http.patch(`/api/storages/${s3WithLimit.id}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        patchBodies.push(body)
        current = {
          ...current,
          capacityBytes: (body.capacityBytes as number | null | undefined) ?? null,
          updatedAt: current.updatedAt + 1,
        }
        return HttpResponse.json(current, { headers: { ETag: `"storage-${current.id}-${current.updatedAt}"` } })
      }),
    )

    renderApp('/admin/storages')

    const card = await screen.findByRole('article', { name: 'Primary S3' })
    expect(await within(card).findByText('Nearly full')).toBeInTheDocument()
    expect(within(card).getByText('/ 1 TB', { exact: false })).toBeInTheDocument()

    await openEditSheet('Primary S3')

    const capacityInput = await screen.findByLabelText('Capacity limit (optional)')
    expect(capacityInput).toHaveValue(1)

    fireEvent.change(capacityInput, { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await screen.findByText('Enter a number greater than 0')).toBeInTheDocument()
    expect(patchBodies).toHaveLength(0)

    fireEvent.change(capacityInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(patchBodies).toHaveLength(1))
    expect(patchBodies[0]?.capacityBytes).toBeNull()
  })

  it('sends optional capacityBytes when creating an S3 storage in the wizard', async () => {
    let createdBody: Record<string, unknown> | null = null
    const created: StorageSummary = {
      ...sampleStorages[0]!,
      id: '01950000-0000-7000-8000-0000000000cc',
      name: 'Cloudflare R2',
      capacityBytes: 500 * GB,
    }

    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [],
          pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 },
        }),
      ),
      http.post('/api/storages', async ({ request }) => {
        createdBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(created, { status: 201 })
      }),
      http.get(`/api/storages/${created.id}/health`, () =>
        HttpResponse.json({ status: 'online', message: 'OK', checkedAt: Date.now() }),
      ),
    )

    renderApp('/admin/storages')
    const [add] = await screen.findAllByRole('button', { name: 'Add storage' })
    fireEvent.click(add!)
    fireEvent.click(await screen.findByRole('button', { name: /Cloudflare R2/ }))
    fireEvent.change(screen.getByPlaceholderText('a1b2c3d4e5f6...'), { target: { value: 'acc123' } })
    fireEvent.change(screen.getByPlaceholderText('airtrove-media'), { target: { value: 'media-bucket' } })
    fireEvent.change(screen.getByPlaceholderText('AKIA...'), { target: { value: 'r2-key' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'r2-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    const capacityInput = await screen.findByLabelText('Capacity limit (optional)')
    fireEvent.change(capacityInput, { target: { value: '500' } })
    fireEvent.click(screen.getByRole('button', { name: 'Finish & connect' }))

    await waitFor(() => {
      expect(createdBody?.capacityBytes).toBe(500 * GB)
    })
  })

  it('switches to Routing rules tab and saves per-kind directories from the redesigned edit sheet', async () => {
    let patchedBody: Record<string, unknown> | null = null
    const primary = sampleStorages[0]!
    const secondary = sampleStorages[1]!

    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [primary, secondary],
          pagination: { page: 1, pageSize: 50, totalItems: 2, totalPages: 1 },
        }),
      ),
      http.get('/api/storage-routing', () => HttpResponse.json({ routing: { music: secondary.id } })),
      http.put('/api/storage-routing', async ({ request }) => {
        const body = (await request.json()) as { routing: Record<string, string | null> }
        return HttpResponse.json({ routing: body.routing })
      }),
      http.get(`/api/storages/${primary.id}`, () =>
        HttpResponse.json(primary, { headers: { ETag: `"storage-${primary.id}-${primary.updatedAt}"` } }),
      ),
      http.patch(`/api/storages/${primary.id}`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(
          { ...primary, directories: { movie: 'Cinema' } },
          { headers: { ETag: `"storage-${primary.id}-${primary.updatedAt + 1}"` } },
        )
      }),
    )

    renderApp('/admin/storages')
    expect(await screen.findByText(primary.name)).toBeInTheDocument()

    await openEditSheet(primary.name)

    expect(await screen.findByText('Basics & status')).toBeInTheDocument()
    expect(screen.getByText('Location & folders')).toBeInTheDocument()
    expect(screen.getByText('Connection & credentials')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Media folders/i }))
    const movieDirInput = await screen.findByLabelText('Movies')
    fireEvent.change(movieDirInput, { target: { value: 'Cinema' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => {
      expect(patchedBody?.directories).toMatchObject({ movie: 'Cinema' })
    })

    fireEvent.click(await screen.findByRole('link', { name: 'Routing rules' }))
    expect(await screen.findByText('Target storage for film downloads')).toBeInTheDocument()
    expect(screen.getByText('Target storage for audiobook downloads')).toBeInTheDocument()
    expect(screen.getByText(`${secondary.name} › /movies/Music/...`)).toBeInTheDocument()
  })

  it('shows human-readable folder name for Google Drive and hides unnecessary OAuth fields for Google Drive and OneDrive [spec: storages/edit-decluttered]', async () => {
    const gdrive: StorageSummary = { ...sampleStorages[2]!, folderPath: 'Media / Archive' }
    const onedrive = sampleStorages[3]!
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [gdrive, onedrive],
          pagination: { page: 1, pageSize: 50, totalItems: 2, totalPages: 1 },
        }),
      ),
      http.get(`/api/storages/${gdrive.id}`, () =>
        HttpResponse.json(gdrive, { headers: { ETag: `"storage-${gdrive.id}-${gdrive.updatedAt}"` } }),
      ),
      http.get(`/api/storages/${onedrive.id}`, () =>
        HttpResponse.json(onedrive, { headers: { ETag: `"storage-${onedrive.id}-${onedrive.updatedAt}"` } }),
      ),
    )

    renderApp('/admin/storages')
    expect(await screen.findByText('/Media/Archive')).toBeInTheDocument()

    await openEditSheet(gdrive.name)

    expect(await screen.findByText('Destination folder')).toBeInTheDocument()
    expect(screen.queryByLabelText('Target folder ID')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('folder_root')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Update credentials' }))
    expect(await screen.findByLabelText('Client ID')).toBeInTheDocument()
    expect(screen.queryByLabelText('Refresh Token')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await openEditSheet(onedrive.name)
    expect(await screen.findByText('Destination folder')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Update credentials' }))
    expect(await screen.findByLabelText('Client ID')).toBeInTheDocument()
    expect(screen.queryByLabelText('Refresh Token')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Drive path')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Tenant ID')).not.toBeInTheDocument()
  })
  it('re-authorizes an Aliyun Drive storage from the edit sheet without raw tokens or drive ids [spec: storages/edit-decluttered]', async () => {
    const alipan: StorageSummary = {
      ...sampleStorages[3]!,
      id: '01950000-0000-7000-8000-0000000000a2',
      name: 'Family Aliyun Drive',
      kind: 'aliyundrive',
      endpoint: 'https://openapi.alipan.com',
      bucket: 'resource',
      prefix: 'Media',
    }
    let startBody: unknown = null
    let patchedBody: Record<string, unknown> | null = null
    server.use(
      ...storageExtras(),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [alipan], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get(`/api/storages/${alipan.id}`, () =>
        HttpResponse.json(alipan, { headers: { ETag: `"storage-${alipan.id}-${alipan.updatedAt}"` } }),
      ),
      http.post('/api/aliyundrive-authorizations', async ({ request }) => {
        startBody = await request.json()
        return HttpResponse.json(
          { authorizationUrl: 'https://openapi.alipan.com/oauth/authorize?state=s2' },
          { status: 201 },
        )
      }),
      http.patch(`/api/storages/${alipan.id}`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(alipan, {
          headers: { ETag: `"storage-${alipan.id}-${alipan.updatedAt + 1}"` },
        })
      }),
    )
    const popup = { closed: false, close: vi.fn(), location: { replace: vi.fn() } }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)

    renderApp('/admin/storages')
    await openEditSheet(alipan.name)
    expect(await screen.findByText('/Media')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Update credentials' }))
    expect(screen.queryByLabelText('Refresh Token')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('resource')).not.toBeInTheDocument()
    fireEvent.change(await screen.findByLabelText('Client ID'), { target: { value: 'alipan-app-id' } })
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'alipan-app-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Re-authorize' }))
    await waitFor(() =>
      expect(popup.location.replace).toHaveBeenCalledWith('https://openapi.alipan.com/oauth/authorize?state=s2'),
    )
    expect(startBody).toEqual({ clientId: 'alipan-app-id', clientSecret: 'alipan-app-secret' })
    const message = new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'aliyundrive-authorization', authorization: 'sealed-grant-2', account: 'Owner' },
    })
    Object.defineProperty(message, 'source', { value: popup })
    window.dispatchEvent(message)
    expect((await screen.findAllByText('Authorized as Owner')).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(patchedBody?.credentials).toEqual({ authorization: 'sealed-grant-2' }))
    open.mockRestore()
  })

  it('warns on a free Quark storage card that playback is limited to low resolution [spec: cloud-drives/quark-free-playback]', async () => {
    const quark = driveStorage('quark-free', 'Quark Drive', 'quark')
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      ...storageExtras({
        usage: usageReport([
          {
            storageId: quark.id,
            totalBytes: 10 * GB,
            usedBytes: 2 * GB,
            account: { name: 'Tester', tier: 'free' },
            byKind: { movie: 2 * GB, series: 0, music: 0, book: 0, unidentified: 0 },
          },
        ]),
      }),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [quark], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
    )
    renderApp('/admin/storages')
    const card = await screen.findByRole('article', { name: 'Quark Drive' })
    fireEvent.click(await within(card).findByRole('button', { name: 'Free' }))
    expect(await screen.findByText('Free accounts play in low resolution (480p) only')).toBeInTheDocument()
  })

  it('hides the Quark playback notice for paid, unknown, or non-Quark storages and normalizes free tier casing [spec: cloud-drives/quark-free-playback]', async () => {
    const upper = driveStorage('quark-upper', 'Quark Upper', 'quark')
    const svip = driveStorage('quark-svip', 'Quark SVIP', 'quark')
    const vip = driveStorage('quark-vip', 'Quark VIP', 'quark')
    const noUsage = driveStorage('quark-no-usage', 'Quark No Usage', 'quark')
    const noAccount = driveStorage('quark-no-account', 'Quark No Account', 'quark')
    const emptyTier = driveStorage('quark-empty-tier', 'Quark Empty Tier', 'quark')
    const unknownTier = driveStorage('quark-unknown-tier', 'Quark Unknown Tier', 'quark')
    const uc = driveStorage('uc-free', 'UC Drive', 'uc')
    const pan = driveStorage('123pan-free', '123 Pan', '123pan')
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      ...storageExtras({
        usage: usageReport([
          usageEntry(upper.id, { tier: ' FREE ' }),
          usageEntry(svip.id, { tier: 'svip' }),
          usageEntry(vip.id, { tier: 'vip' }),
          usageEntry(noAccount.id),
          usageEntry(emptyTier.id, { name: 'Tester', tier: '' }),
          usageEntry(unknownTier.id, { tier: 'trial' }),
          usageEntry(uc.id, { name: 'Tester', tier: 'free' }),
          usageEntry(pan.id, { name: 'Tester', tier: 'free' }),
        ]),
      }),
      http.get('/api/storages', () =>
        HttpResponse.json({
          items: [upper, svip, vip, noUsage, noAccount, emptyTier, unknownTier, uc, pan],
          pagination: { page: 1, pageSize: 50, totalItems: 9, totalPages: 1 },
        }),
      ),
    )
    renderApp('/admin/storages')
    const upperCard = await screen.findByRole('article', { name: 'Quark Upper' })
    expect(await within(upperCard).findByRole('button', { name: 'Free' })).toBeInTheDocument()
    for (const name of [
      'Quark SVIP',
      'Quark VIP',
      'Quark No Usage',
      'Quark No Account',
      'Quark Empty Tier',
      'Quark Unknown Tier',
      'UC Drive',
      '123 Pan',
    ]) {
      const card = await screen.findByRole('article', { name })
      expect(within(card).queryByRole('button', { name: /^(Free|VIP|SVIP|trial)$/ })).toBeNull()
    }
    expect(within(await screen.findByRole('article', { name: 'Quark SVIP' })).getByText('SVIP')).toBeInTheDocument()
    expect(within(screen.getByRole('article', { name: 'Quark VIP' })).getByText('VIP')).toBeInTheDocument()
    expect(within(screen.getByRole('article', { name: 'UC Drive' })).getByText('Free')).toBeInTheDocument()
    expect(within(screen.getByRole('article', { name: '123 Pan' })).getByText('Free')).toBeInTheDocument()
  })

  it('shows the free Quark playback notice in Chinese when the locale is zh-CN [spec: cloud-drives/quark-free-playback]', async () => {
    const quark = driveStorage('quark-zh', '夸克网盘', 'quark')
    server.use(
      http.get('/api/edition', () => HttpResponse.json(editionSummary())),
      http.put('/api/account/interface-language', () => HttpResponse.json({ language: 'zh-CN' })),
      ...storageExtras({
        usage: usageReport([
          {
            storageId: quark.id,
            totalBytes: 10 * GB,
            usedBytes: 2 * GB,
            account: { name: 'Tester', tier: 'free' },
            byKind: { movie: 2 * GB, series: 0, music: 0, book: 0, unidentified: 0 },
          },
        ]),
      }),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [quark], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
    )
    const previousLanguage = localStorage.getItem('language')
    localStorage.setItem('language', 'zh-CN')
    await i18n.changeLanguage('zh-CN')
    try {
      renderApp('/admin/storages')
      const card = await screen.findByRole('article', { name: '夸克网盘' })
      fireEvent.click(await within(card).findByRole('button', { name: '免费版' }))
      expect(await screen.findByText('免费版只能播放低画质（480p）')).toBeInTheDocument()
    } finally {
      if (previousLanguage === null) localStorage.removeItem('language')
      else localStorage.setItem('language', previousLanguage)
      await i18n.changeLanguage('en-US')
    }
  })

  it('picks a Google Drive subfolder from the saved folder name and says what the change does [spec: storages/edit-decluttered]', async () => {
    const gdrive: StorageSummary = { ...sampleStorages[2]!, folderPath: 'Media / Archive' }
    const listingBodies: unknown[] = []
    const patchBodies: Array<{ id: string; body: Record<string, unknown> }> = []
    server.use(
      ...storagesApi([gdrive], {
        usage: usageReport([usageEntry(gdrive.id)]),
        listingBodies,
        patchBodies,
        listing: (body) =>
          body.parent === 'folder_root' ? { items: [{ name: 'Films', locator: 'f-films' }] } : { items: [] },
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet(gdrive.name)
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    const films = await screen.findByRole('button', { name: 'Films' })
    expect(listingBodies[0]).toEqual({
      storageId: gdrive.id,
      kind: 'google_drive',
      endpoint: 'https://www.googleapis.com',
      bucket: 'folder_root',
      parent: 'folder_root',
    })
    expect(screen.getByRole('button', { name: 'Media/Archive' })).toHaveAttribute('aria-current', 'true')
    expect(document.body.textContent).not.toContain('folder_root')

    fireEvent.click(films)
    expect(await screen.findByText('/Media/Archive/Films')).toBeInTheDocument()
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent(folderChangeNotice)
    expect(notice).not.toHaveTextContent(folderChangePlaybackNotice)
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(patchBodies).toHaveLength(1))
    expect(patchBodies[0]?.body).toMatchObject({ bucket: 'f-films', folderPath: 'Media/Archive/Films' })
  })

  it('names an unknown Google Drive folder as selected and saves its subfolder with an ellipsis [spec: storages/edit-decluttered]', async () => {
    const gdrive = sampleStorages[2]!
    const patchBodies: Array<{ id: string; body: Record<string, unknown> }> = []
    server.use(
      ...storagesApi([gdrive], {
        usage: usageReport([usageEntry(gdrive.id)]),
        patchBodies,
        listing: (body) =>
          body.parent === 'folder_root' ? { items: [{ name: 'Films', locator: 'f-films' }] } : { items: [] },
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet(gdrive.name)
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    const films = await screen.findByRole('button', { name: 'Films' })
    expect(screen.getByRole('button', { name: 'Selected folder' })).toHaveAttribute('aria-current', 'true')
    expect(document.body.textContent).not.toContain('folder_root')

    fireEvent.click(films)
    expect(await screen.findByText('/…/Films')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(patchBodies).toHaveLength(1))
    expect(patchBodies[0]?.body).toMatchObject({ bucket: 'f-films', folderPath: '…/Films' })
  })

  it('shows the folder change notice for OneDrive without the Google Drive sentence and hides it when going back [spec: storages/edit-decluttered]', async () => {
    const onedrive = sampleStorages[3]!
    server.use(
      ...storagesApi([onedrive], {
        usage: usageReport([usageEntry(onedrive.id)]),
        listing: (body) =>
          body.parent === 'media' ? { items: [{ name: 'Films', locator: 'media/Films' }] } : { items: [] },
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet(onedrive.name)
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Films' }))
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent(folderChangeNotice)
    expect(notice).not.toHaveTextContent(folderChangePlaybackNotice)

    const nav = screen.getByRole('navigation', { name: 'Root' })
    fireEvent.click(within(nav).getByRole('button', { name: 'media' }))
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  })

  it('moves the open folder browser to the root when Use root is pressed [spec: storages/edit-decluttered]', async () => {
    const onedrive = sampleStorages[3]!
    const listingBodies: unknown[] = []
    server.use(
      ...storagesApi([onedrive], {
        usage: usageReport([usageEntry(onedrive.id)]),
        listingBodies,
        listing: () => ({ items: [] }),
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet(onedrive.name)
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    await waitFor(() => expect(listingBodies).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Use root' }))
    await waitFor(() => expect(listingBodies).toHaveLength(2))
    expect(listingBodies[1]).toMatchObject({ parent: '' })
    expect(screen.getByRole('button', { name: 'Root' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('status')).toHaveTextContent(folderChangeNotice)
  })

  it('shows a folder listing error in the edit sheet and keeps the saved folder [spec: storages/edit-decluttered]', async () => {
    const onedrive = sampleStorages[3]!
    const patchBodies: Array<{ id: string; body: Record<string, unknown> }> = []
    server.use(
      ...storagesApi([onedrive], {
        usage: usageReport([usageEntry(onedrive.id)]),
        patchBodies,
        listing: () =>
          HttpResponse.json(
            {
              type: 'https://app.example/api/problems/storage-unavailable',
              title: 'The storage is unavailable',
              status: 502,
              detail: 'The drive refused the sign-in.',
              instance: 'urn:request:test',
            },
            { status: 502 },
          ),
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet(onedrive.name)
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    expect(await screen.findByText('The drive refused the sign-in.')).toBeInTheDocument()
    expect(screen.getAllByText('/media').length).toBeGreaterThan(0)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(patchBodies).toHaveLength(1))
    expect(patchBodies[0]?.body).toMatchObject({ prefix: 'media' })
  })

  it('shows the folder change notice only when the storage may hold files [spec: storages/edit-decluttered]', async () => {
    const empty: StorageSummary = {
      ...sampleStorages[3]!,
      id: '01950000-0000-7000-8000-0000000000e1',
      name: 'Empty OneDrive',
    }
    const missing: StorageSummary = {
      ...sampleStorages[3]!,
      id: '01950000-0000-7000-8000-0000000000e2',
      name: 'Disabled OneDrive',
      isEnabled: false,
    }
    server.use(
      ...storagesApi([empty, missing], {
        usage: usageReport([
          {
            storageId: empty.id,
            totalBytes: 0,
            usedBytes: 0,
            byKind: { movie: 0, series: 0, music: 0, book: 0, unidentified: 0 },
          },
        ]),
        listing: (body) =>
          body.parent === 'media' ? { items: [{ name: 'Films', locator: 'media/Films' }] } : { items: [] },
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet('Empty OneDrive')
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Films' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await openEditSheet('Disabled OneDrive')
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a folder' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Films' }))
    expect(await screen.findByRole('status')).toHaveTextContent(folderChangeNotice)
  })

  it('shows the folder change notice for an S3 prefix and hides it when the prefix is set back [spec: storages/edit-decluttered]', async () => {
    const s3: StorageSummary = { ...sampleStorages[0]!, prefix: 'media' }
    server.use(
      ...storagesApi([s3], {
        usage: usageReport([usageEntry(s3.id)]),
      }),
    )
    renderApp('/admin/storages')
    await openEditSheet(s3.name)
    const input = await screen.findByLabelText('Path prefix')
    fireEvent.change(input, { target: { value: 'media2' } })
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent(folderChangeNotice)
    expect(notice).not.toHaveTextContent(folderChangePlaybackNotice)
    fireEvent.change(input, { target: { value: 'media/' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'media2' } })
    expect(screen.getByRole('status')).toHaveTextContent(folderChangeNotice)
    fireEvent.change(input, { target: { value: 'media' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('shows the folder change notice in Chinese when the locale is zh-CN [spec: storages/edit-decluttered]', async () => {
    const onedrive = sampleStorages[3]!
    server.use(
      http.put('/api/account/interface-language', () => HttpResponse.json({ language: 'zh-CN' })),
      ...storagesApi([onedrive], {
        usage: usageReport([usageEntry(onedrive.id)]),
        listing: (body) =>
          body.parent === 'media' ? { items: [{ name: 'Films', locator: 'media/Films' }] } : { items: [] },
      }),
    )
    const previousLanguage = localStorage.getItem('language')
    localStorage.setItem('language', 'zh-CN')
    await i18n.changeLanguage('zh-CN')
    try {
      renderApp('/admin/storages')
      await openEditSheet(onedrive.name, '编辑存储')
      fireEvent.click(await screen.findByRole('button', { name: '选择文件夹' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Films' }))
      expect(await screen.findByRole('status')).toHaveTextContent(
        '已有的文件留在原处，只有新的下载会存到新文件夹。下次扫描会把新文件夹以外的文件移出媒体库，换回原文件夹并重新扫描即可恢复。',
      )
    } finally {
      if (previousLanguage === null) localStorage.removeItem('language')
      else localStorage.setItem('language', previousLanguage)
      await i18n.changeLanguage('en-US')
    }
  })
})
