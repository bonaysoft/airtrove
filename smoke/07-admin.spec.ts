import { isDownloadFinished } from '../shared/downloads'
import type { DownloaderSummary, DownloadSummary, Torrent, TorrentFull } from '../shared/types/acquisition'
import type { MediaFile, StorageScan } from '../shared/types/library'
import type { StorageSummary } from '../shared/types/storage'
import { fixtures } from './fixtures'
import { playFilm } from './playback'
import { expect, expectStatus, read, records, test } from './support'

type SmokeDownload = Pick<DownloadSummary, 'id' | 'name' | 'resourceKey' | 'stage' | 'status'> & {
  storageId: string
  result: { objectId: string } | null
  progress: { storageUploadedBytes: number }
  error: string | null
}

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

test('9 · Re-download, replace and play the standing public-domain film', async ({ page }) => {
  test.setTimeout(8 * 60_000)
  const api = page.request
  const fixture = fixtures.acquisition
  const getFiles = () =>
    read<{ items: MediaFile[]; pagination: { totalItems: number } }>(
      api.get('/api/media-files', { params: { tmdbId: fixture.tmdbId, mediaType: 'movie' }, timeout: 12_000 }),
      'Library stage: read the reserved film’s files',
    )
  const baseline = await getFiles()
  const [file] = baseline.items
  if (
    baseline.pagination.totalItems !== 1 ||
    file?.objectKey !== fixture.archivePath ||
    file.sizeBytes !== fixture.fileBytes
  ) {
    throw new Error(
      `Library preflight: expected one reserved copy of ${fixture.title} matching the fixture path and size.`,
    )
  }
  const storage = await read<StorageSummary>(
    api.get(`/api/storages/${file.storageId}`),
    'Read the reserved file’s storage',
  )
  if (storage.kind !== 'google_drive' || !storage.isEnabled) {
    throw new Error('Archive preflight: the reserved film must be on an enabled Google Drive storage.')
  }

  const taskPath = (id: string) => `/api/downloads/${id}`
  const clean = async ({ id, status }: Pick<SmokeDownload, 'id' | 'status'>) => {
    if (!isDownloadFinished(status)) {
      await expectStatus(api.put(`${taskPath(id)}/cancellation`), 'Cancel the smoke download', 200, 201, 404)
    }
    await expectStatus(api.delete(taskPath(id)), 'Remove the smoke download record', 204, 404)
    await expectStatus(api.get(taskPath(id)), 'Verify the smoke download record is gone', 404)
  }
  const cleanPreviousRuns = async () => {
    for await (const task of records<SmokeDownload>(api, '/api/downloads')) {
      if (
        task.resourceKey === fixture.mediaKey &&
        task.name === fixture.releaseTitle &&
        task.storageId === file.storageId
      )
        await clean(task)
    }
  }
  await cleanPreviousRuns()

  const release = await test.step('Search', async () => {
    const { items } = await read<{ items: TorrentFull[] }>(
      api.get('/api/torrents', {
        params: { q: fixture.query, mediaKey: fixture.mediaKey, view: 'full', pageSize: 50 },
        timeout: 65_000,
      }),
      `Search stage: find the pinned public-domain release of ${fixture.title}`,
    )
    const match = items.find(
      ({ title, infoUrl, size }) =>
        title === fixture.releaseTitle && infoUrl === fixture.releaseUrl && size === fixture.releaseBytes,
    )
    if (!match) throw new Error(`Search stage: the pinned Internet Archive release of ${fixture.title} is missing.`)
    return match
  })

  const { items: nodes } = await read<{ items: DownloaderSummary[] }>(
    api.get('/api/downloaders'),
    'List download nodes',
  )
  const online = nodes.filter(
    ({ enabled, node, healthStatus, supportedSourceTypes }) =>
      enabled && node && healthStatus === 'online' && supportedSourceTypes.includes(release.sourceType),
  )
  const downloader = online.find(({ node }) => node?.nodeName === 'localmba') ?? online[0]
  if (!downloader) throw new Error('Download stage: no compatible node is online.')
  const source = await read<Torrent>(
    api.get(`/api/torrents/${encodeURIComponent(release.id)}`, { params: { mediaKey: fixture.mediaKey } }),
    'Search stage: obtain the pinned release reference',
  )
  if (!source.resourceRef) throw new Error('Search stage: the pinned release returned no download reference.')

  let task: SmokeDownload | undefined
  try {
    const created = await expectStatus(
      api.post('/api/downloads', {
        headers: { 'Idempotency-Key': `airtrove-smoke-${fixture.tmdbId}-${crypto.randomUUID()}` },
        data: { resourceRef: source.resourceRef, downloaderId: downloader.id, storageId: file.storageId },
        timeout: 30_000,
      }),
      'Download stage: submit the pinned release to the node',
      201,
    )
    task = (await created.json()) as SmokeDownload
    const path = taskPath(task.id)
    const progress = async (stage: string) => {
      const state = await read<SmokeDownload>(
        api.get(path, { timeout: 10_000 }),
        `${stage} stage: read download status`,
      )
      task = state
      if (state.status === 'failed' || state.status === 'canceled') {
        throw new Error(`${stage} stage: download ${state.id} ${state.status}. ${state.error ?? ''}`.trim())
      }
      return state
    }
    await test.step('Download', async () => {
      await expect
        .poll(
          async () => {
            const state = await progress('Download')
            return state.stage === 'uploading' || state.status === 'completed' ? 'downloaded' : state.status
          },
          {
            timeout: 180_000,
            intervals: [1_000, 3_000],
            message: 'Download stage: the node transfers the pinned release',
          },
        )
        .toBe('downloaded')
    })
    await test.step('Archive', async () => {
      await expect
        .poll(async () => (await progress('Archive')).status, {
          timeout: 120_000,
          intervals: [1_000, 3_000],
          message: 'Archive stage: the node completes the Google Drive upload',
        })
        .toBe('completed')
      expect(task?.result?.objectId, 'Archive stage: the completed upload used the original path').toBe(file.objectKey)
      expect(task?.progress.storageUploadedBytes, 'Archive stage: the entire MP4 was uploaded').toBe(fixture.fileBytes)
    })
    await test.step('Library', async () => {
      await expect
        .poll(getFiles, { timeout: 30_000, message: 'Library stage: the reserved film still has exactly one file' })
        .toMatchObject({
          pagination: { totalItems: 1 },
          items: [{ id: file.id, storageId: file.storageId, objectKey: file.objectKey, sizeBytes: fixture.fileBytes }],
        })
    })
    await test.step('Playback stage', () => playFilm(page, fixture.tmdbId))
  } finally {
    if (task) await clean(task)
    else await cleanPreviousRuns()
  }
})
