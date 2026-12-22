import {
  MetadataBusyError,
  ResourceNotFoundError,
  ResourceUnavailableError,
  ResourceUpstreamError,
} from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { inboxDeps } from '@server/modules/notifications/testing'
import { createMemorySiteSettings, type Job, type JobHandlers, recoverJobs, runJob } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryJobQueue, createMemoryJobsRepo } from '@server/modules/platform/testing'
import { JOB_LEASE_MS, JOB_MAX_ATTEMPTS } from '@server/modules/platform/usecases/jobs'
import type { StorageGateway, StorageRecord, StoredFilePage } from '@server/modules/storage'
import type { Deps } from '@server/modules/views/usecases/deps'
import { bookWork } from '@server/test-support/composed-books'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { episodeKey, seriesKey } from '../domain/item-keys'
import type {
  LibraryCatalog,
  LibraryFileRecord,
  ScannedFiles,
  StorageScanFileRecord,
  UnidentifiedFilesRepo,
} from '../ports'
import { scannedFiles as realScannedFiles } from '../repos/scanned-files'
import type { LibraryKind } from './kinds/kind'
import {
  cancelStorageScan,
  createStorageScan,
  getStorageScan,
  listStorageScans,
  runStorageScanJob,
} from './storage-scans'

const SECRET = '0123456789abcdef0123456789abcdef'

async function storageRecord(prefix: string | null = null): Promise<StorageRecord> {
  return {
    id: 'storage-1',
    name: 'Media',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'auto',
    prefix,
    capacityBytes: null,
    credentialsEncrypted: await encryptConnectorPayload(SECRET, { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' }),
    options: { forcePathStyle: true },
    isDefault: true,
    isEnabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  }
}

async function processStorageScan(deps: Deps, scanId: string, now: () => number = Date.now): Promise<boolean> {
  const handlers = { storage_scan: (job) => runStorageScanJob(deps, SECRET, job, now) } as JobHandlers
  await runJob(deps, scanId, handlers, now)
  return (await deps.jobsRepo.get(scanId))?.status === 'queued'
}

function fakeScanFiles() {
  const rows = new Map<string, StorageScanFileRecord>()
  const repo: Pick<UnidentifiedFilesRepo, 'record' | 'forget' | 'markListed' | 'forgetMissing'> = {
    markListed: vi.fn(async () => new Map()),
    forgetMissing: vi.fn(async () => {}),
    async record(record) {
      const existing = rows.get(record.objectKey)
      if (existing && existing.status !== 'unidentified') return false
      rows.set(record.objectKey, { ...record, id: existing?.id ?? record.id })
      return true
    },
    async forget(_storageId, objectKey) {
      if (rows.get(objectKey)?.status === 'unidentified') rows.delete(objectKey)
    },
  }
  return { repo, rows }
}

const scannedFiles: ScannedFiles = {
  classify: (path) => (/\.(nfo|lrc)$/i.test(path) ? 'other' : path.endsWith('.srt') ? 'subtitle' : 'movies'),
  read: (_type, path) =>
    path.endsWith('.nfo')
      ? null
      : { title: path.split('/').pop() ?? '', creator: null, year: null, seasonNumber: null, episodeNumber: null },
}

const PLACEMENT = { collection: 'movies' as const, items: [] }

type AlbumSearch = (input: { q?: string; artist?: string }) => Promise<unknown>

const noArtists = async (names: readonly string[]) => names.map(() => ({ items: [], degraded: false }))
const batched = (albums: AlbumSearch) => ({
  albums: async (inputs: readonly { q?: string; artist?: string }[]) =>
    Promise.all(inputs.map((input) => albums(input))),
  artists: noArtists,
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function depsWith(
  pages: Array<StoredFilePage | Error>,
  locate: LibraryKind['locate'] = vi.fn(async () => PLACEMENT),
  prefix: string | null = null,
) {
  const storage = await storageRecord(prefix)
  const jobsRepo = createMemoryJobsRepo()
  const jobQueue = createMemoryJobQueue()
  const scanFiles = fakeScanFiles()
  const listFiles = vi.fn<StorageGateway['listFiles']>(async () => {
    const page = pages.shift()
    if (!page || page instanceof Error) throw page ?? new Error('no page')
    return page
  })
  const inbox = inboxDeps([
    { id: 'admin-1', role: 'admin' },
    { id: 'admin-2', role: 'admin' },
    { id: 'member', role: 'user' },
  ])
  const deps = {
    ...inbox,
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
    storagesRepo: { getEnabled: async (id: string) => (id === storage.id ? storage : null) },
    storageGateways: { s3: { listFiles } },
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: { baseUrl: () => 'https://tmdb-proxy.example.test/3', providers: async () => ['tmdb'] },
    libraryCatalog: {
      file: vi.fn(async () => ({ id: 'filed' })),
      fileSubtitle: vi.fn(async () => {}),
      filedPaths: async (_storageId: string, paths: readonly string[]) =>
        new Set(paths.filter((path) => path.includes('Old'))),
      filesOf: vi.fn<LibraryCatalog['filesOf']>(async () => []),
      removeFile: vi.fn<LibraryCatalog['removeFile']>(async () => null),
      markFileSeen: vi.fn<LibraryCatalog['markFileSeen']>(async () => {}),
    },
    events: { publish: vi.fn(async () => {}) },
    scannedFiles,
    jobsRepo,
    jobQueue,
    unidentifiedFilesRepo: scanFiles.repo,
    mediaKinds: { ...testMediaKinds, library: [{ ...testMediaKinds.video.library, locate }] },
  } as unknown as Deps
  return { deps, jobsRepo, jobQueue, scanFiles, listFiles, inbox: inbox.inboxRepo, storage }
}

const file = (key: string) => ({ key, name: key.split('/').pop() as string, sizeBytes: 10 })

const filedFile = (id: string, path: string, updatedAt: number): LibraryFileRecord => ({
  id,
  itemId: `item-${id}`,
  itemType: 'Movie',
  storageId: 'storage-1',
  key: path,
  path,
  name: path.split('/').pop() as string,
  sizeBytes: 10,
  container: 'mkv',
  mediaInfo: null,
  createdAt: 1,
  updatedAt,
})

describe('storage scans', () => {
  describe('a file the scan moves to another song [spec: music/playlists/held-under-alias]', () => {
    const SONG = '01a27ed2-9766-70f3-a061-90a861e8cbb8'
    const ALIAS = '01a27d59-7a57-7820-89f8-cd22574acb64'
    async function movingScan(recording: () => Promise<unknown>) {
      const { deps, storage } = await depsWith([{ files: [file('Music/A/Song.flac')], cursor: null }])
      vi.mocked(deps.libraryCatalog.file).mockResolvedValue({
        id: 'filed',
        itemId: 'holder',
        movedFrom: 'synced',
      } as never)
      const song = (id: string, songKey: string) => ({ id, identity: { songKey, albumKey: 'airmeta:album:album-1' } })
      const identify = vi.fn(async () => ({ itemId: 'holder', mergedFrom: 'synced' }))
      Object.assign(deps, {
        songsRepo: {
          get: async (id: string) => song(id, `airmeta:song:${id === 'synced' ? ALIAS : SONG}`),
          identify,
        },
        musicDetail: { recording },
      })
      const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin', mode: 'full' })
      await processStorageScan(deps, scan.id)
      return { deps, identify, scan: await getStorageScan(deps, scan.id) }
    }

    it('joins the song the file leaves to the song it is filed on, when AirMeta answers them as one', async () => {
      const { deps, identify, scan } = await movingScan(async () => ({
        mediaKey: `airmeta:song:${SONG}`,
        idAliases: [ALIAS],
      }))
      expect(identify).toHaveBeenCalledWith(
        'synced',
        { songKey: `airmeta:song:${SONG}`, albumKey: 'airmeta:album:album-1', songAliases: [ALIAS] },
        expect.any(Number),
      )
      expect(deps.events.publish).toHaveBeenCalledWith({
        name: 'song.merged',
        payload: { fromItemId: 'synced', toItemId: 'holder' },
      })
      expect(scan).toMatchObject({ status: 'completed', addedCount: 1, failedCount: 0 })
    })

    it('still files the file when AirMeta cannot answer', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { identify, scan } = await movingScan(async () => {
        throw new MetadataBusyError(30)
      })
      expect(identify).not.toHaveBeenCalled()
      expect(scan).toMatchObject({ status: 'completed', addedCount: 1, failedCount: 0 })
    })
  })

  it('forgets the lyrics kept for songs beside a sidecar .lrc the scan finds [spec: music/lyrics/kept]', async () => {
    const { deps, storage } = await depsWith([
      { files: [file('Music/A/Song.LRC'), file('Music/A/Song.flac'), file('Music/A/Other.lrc')], cursor: null },
      { files: [file('Music/A/Song.flac')], cursor: null },
    ])
    const forgetBeside = vi.fn(async () => {})
    Object.assign(deps, { trackLyricsRepo: { forgetBeside } })
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin' })
    await processStorageScan(deps, scan.id)
    expect(forgetBeside).toHaveBeenCalledExactlyOnceWith(
      storage.id,
      ['music/a/song', 'music/a/other'],
      expect.any(Number),
    )
    const again = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin' })
    await processStorageScan(deps, again.id)
    expect(forgetBeside).toHaveBeenCalledTimes(1)
  })

  it('skips only confirmed unchanged files and supports a full refresh [spec: library/scan-incremental]', async () => {
    const old = { ...file('Movies/Old.mkv'), revision: 'v1' }
    const page = { files: [old], cursor: null }
    const locate = vi.fn<LibraryKind['locate']>(async () => PLACEMENT)
    const { deps, storage } = await depsWith(
      [
        page,
        page,
        page,
        { files: [{ ...old, revision: 'v2' }], cursor: null },
        page,
        { files: [file(old.key)], cursor: null },
        { files: [old, old], cursor: null },
      ],
      locate,
    )
    const revisions = new Map<string, string | null>()
    deps.libraryCatalog.markUnchangedSeen = vi.fn<NonNullable<LibraryCatalog['markUnchangedSeen']>>(
      async (_storage, entries) =>
        new Set(entries.filter((e) => revisions.get(e.key) === e.revision).map((e) => e.key)),
    )
    deps.libraryCatalog.rememberRevisions = vi.fn<NonNullable<LibraryCatalog['rememberRevisions']>>(
      async (_storage, entries) => {
        for (const e of entries) revisions.set(e.key, e.revision)
      },
    )
    const run = async (mode?: 'full') => {
      const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin', mode })
      await processStorageScan(deps, scan.id)
      return getStorageScan(deps, scan.id)
    }
    expect(await run()).toMatchObject({ mode: 'incremental', processedCount: 1, updatedCount: 1, skippedCount: 0 })
    expect(await run()).toMatchObject({ processedCount: 1, updatedCount: 0, skippedCount: 1 })
    expect(locate).toHaveBeenCalledTimes(1)
    expect(await run('full')).toMatchObject({ mode: 'full', skippedCount: 0, updatedCount: 1 })
    expect(deps.libraryCatalog.markUnchangedSeen).toHaveBeenCalledTimes(2)
    expect(await run()).toMatchObject({ skippedCount: 0, updatedCount: 1 })
    storage.prefix = 'Changed'
    expect(await run()).toMatchObject({ skippedCount: 0, updatedCount: 1 })
    expect(await run()).toMatchObject({ skippedCount: 0, updatedCount: 1 })
    expect(await run()).toMatchObject({ skippedCount: 0, updatedCount: 2 })
  })

  it('returns one active scan and stops queued scans without listing or removing files [spec: library/scan-cancel]', async () => {
    const { deps, listFiles, jobQueue } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const scan = await createStorageScan(deps, input)
    expect(await createStorageScan(deps, input)).toEqual(scan)
    expect(jobQueue.sent).toHaveLength(1)
    expect(await cancelStorageScan(deps, 'absent')).toBe('missing')
    expect(await cancelStorageScan(deps, scan.id)).toBe('accepted')
    expect(await cancelStorageScan(deps, scan.id)).toBe('accepted')
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'queued', cancelRequested: true })
    await processStorageScan(deps, scan.id)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'cancelled', cancelRequested: false })
    expect(listFiles).not.toHaveBeenCalled()
    expect(deps.libraryCatalog.filesOf).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
  })

  it('publishes bounded progress during a page and cancels before reconciling missing files [spec: library/scan-cancel]', async () => {
    const { deps, jobsRepo } = await depsWith([
      {
        files: Array.from({ length: 9 }, (_, i) => file(`Movies/${i}.mkv`)),
        foldersVisited: 3,
        pendingFolders: 2,
        currentFolder: 'Movies',
        cursor: 'private-token',
      },
    ])
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 1)
    const report = jobsRepo.reportProgress
    let snapshot: Awaited<ReturnType<typeof getStorageScan>> | undefined
    jobsRepo.reportProgress = async (...args) => {
      await report(...args)
      snapshot = await getStorageScan(deps, scan.id)
      await cancelStorageScan(deps, scan.id)
      return jobsRepo.get(scan.id)
    }
    let clock = 2
    await processStorageScan(deps, scan.id, () => (clock += 3100))
    expect(snapshot).toMatchObject({
      status: 'running',
      processedCount: 4,
      foldersVisited: 3,
      pendingFolders: 2,
      currentFolder: 'Movies',
    })
    expect(snapshot).not.toHaveProperty('scope')
    expect(snapshot).not.toHaveProperty('cursor')
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'cancelled', addedCount: 4 })
    expect(deps.libraryCatalog.filesOf).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
  })

  it('honors cancellation during the final listing and rejects changes once removal starts [spec: library/scan-cancel]', async () => {
    const { deps, listFiles } = await depsWith([{ files: [], cursor: null }])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const scan = await createStorageScan(deps, input)
    listFiles.mockImplementationOnce(async () => {
      await cancelStorageScan(deps, scan.id)
      return { files: [], cursor: null }
    })
    await processStorageScan(deps, scan.id)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'cancelled' })
    expect(deps.libraryCatalog.filesOf).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
    const second = await createStorageScan(deps, input)
    await processStorageScan(deps, second.id)
    expect(await cancelStorageScan(deps, second.id)).toBe('closed')
    expect(await getStorageScan(deps, second.id)).toMatchObject({ status: 'completed' })
  })

  it('keeps missing files when the root changes during the last page [spec: library/scan-removes-after-a-full-listing]', async () => {
    const { deps, storage, listFiles } = await depsWith([])
    listFiles.mockImplementationOnce(async () => {
      storage.bucket = 'different'
      return { files: [], cursor: null }
    })
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin' })
    await processStorageScan(deps, scan.id)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('settings changed'),
    })
    expect(deps.libraryCatalog.filesOf).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
  })

  it('does not apply a cursor to a changed storage root [spec: library/scan-removes-after-a-full-listing]', async () => {
    const { deps, storage, listFiles } = await depsWith([{ files: [], cursor: 'cursor' }])
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin' })
    await processStorageScan(deps, scan.id)
    storage.prefix = 'New'
    await processStorageScan(deps, scan.id)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('settings changed'),
    })
    expect(listFiles).toHaveBeenCalledTimes(1)
    expect(deps.libraryCatalog.filesOf).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
  })

  it('stops on an administrator credential change but not token refresh', async () => {
    const { deps, storage, listFiles } = await depsWith([
      { files: [], cursor: 'next' },
      { files: [], cursor: 'last' },
    ])
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin' })
    await processStorageScan(deps, scan.id)
    storage.credentialsEncrypted = (await storageRecord()).credentialsEncrypted
    await processStorageScan(deps, scan.id)
    storage.updatedAt++
    await processStorageScan(deps, scan.id)
    expect(listFiles).toHaveBeenCalledTimes(2)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('settings changed'),
    })
  })
  it('accepts concurrent cancellation even if listing then fails', async () => {
    const { deps, storage, listFiles } = await depsWith([])
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin' })
    const replies: string[] = []
    listFiles.mockImplementationOnce(async () => {
      replies.push(...(await Promise.all([cancelStorageScan(deps, scan.id), cancelStorageScan(deps, scan.id)])))
      throw new Error('unavailable')
    })
    await processStorageScan(deps, scan.id)
    expect(replies).toEqual(['accepted', 'accepted'])
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'cancelled' })
  })
  it('can dispatch again after a rejected queue send', async () => {
    const { deps, jobQueue } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    vi.spyOn(jobQueue, 'send').mockRejectedValueOnce(new Error('offline'))
    await expect(createStorageScan(deps, input)).rejects.toThrow()
    const scan = await createStorageScan(deps, input)
    expect(jobQueue.sent.map((row) => row.jobId)).toEqual([scan.id])
  })
  it('counts new files once across a busy page retry', async () => {
    const files = Array.from({ length: 5 }, (_, i) => ({ ...file(`Movies/${i}.mkv`), revision: '1' }))
    let calls = 0
    const { deps } = await depsWith(
      [
        { files, cursor: null },
        { files, cursor: null },
      ],
      async () => {
        if (++calls === 5) throw new MetadataBusyError(1)
        return PLACEMENT
      },
    )
    const seen = new Set<string>()
    deps.libraryCatalog.markUnchangedSeen = async () => new Set(seen)
    deps.libraryCatalog.rememberRevisions = async (_, entries) => {
      for (const entry of entries) seen.add(entry.key)
    }
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 100)
    await processStorageScan(deps, scan.id, () => 100)
    await processStorageScan(deps, scan.id, () => 999999)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'completed',
      addedCount: 5,
      skippedCount: 0,
      processedCount: 5,
    })
  })
  it('keeps the removal count across a failed deletion', async () => {
    const page = { files: [], cursor: null }
    const { deps } = await depsWith([page, page])
    const a = filedFile('a', 'Movies/A', 1),
      b = filedFile('b', 'Movies/B', 1)
    vi.mocked(deps.libraryCatalog.filesOf).mockResolvedValueOnce([a, b]).mockResolvedValueOnce([b])
    vi.mocked(deps.libraryCatalog.removeFile)
      .mockResolvedValueOnce(a)
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(b)
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 100)
    await processStorageScan(deps, scan.id, () => 100)
    await processStorageScan(deps, scan.id, () => 999999)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'completed', removedCount: 2 })
  })
  it('tells each administrator what a finished scan found [spec: notifications/scan-finished]', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async (_deps, source) => {
      const path = source.from === 'scan' ? source.path : ''
      if (path.includes('Bad')) throw new Error('TMDB down')
      return path.includes('Mystery') ? null : PLACEMENT
    })
    const { deps, inbox } = await depsWith(
      [
        {
          files: [
            file('Airtrove/Known.mkv'),
            file('Airtrove/Old.mkv'),
            file('Airtrove/Mystery.mkv'),
            file('Airtrove/Bad.mkv'),
          ],
          cursor: null,
        },
      ],
      locate,
      '/Airtrove/',
    )
    const scan = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin-1',
    })
    expect(await processStorageScan(deps, scan.id)).toBe(false)
    expect(inbox.rows.map((row) => [row.userId, row.event, row.payload, row.link])).toEqual(
      ['admin-1', 'admin-2'].map((userId) => [
        userId,
        'storage-scan-finished',
        { path: 'Airtrove', scan: { added: 1, updated: 1, unidentified: 1, failed: 1, removed: 0 } },
        '/admin/storages',
      ]),
    )
  })

  it('stops for the catalog to clear instead of failing the file it reached [spec: metadata/busy-pauses-background-work]', async () => {
    const busy = new MetadataBusyError(60)
    const { deps, scanFiles } = await depsWith([{ files: [file('Airtrove/Busy.mkv')], cursor: null }], async () => {
      throw busy
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    const job = (await deps.jobsRepo.get(scan.id)) as Job

    await expect(runStorageScanJob(deps, SECRET, job)).rejects.toBe(busy)
    expect(scanFiles.rows.size).toBe(0)
  })

  it('queues a scan of an enabled storage', async () => {
    const { deps, jobQueue } = await depsWith([])
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 5)
    expect(scan).toMatchObject({ storageId: 'storage-1', status: 'queued', addedCount: 0, createdAt: 5 })
    expect(jobQueue.sent).toEqual([{ jobId: scan.id }])
    expect(await getStorageScan(deps, scan.id)).toEqual(scan)
    expect((await listStorageScans(deps, { page: 1, pageSize: 20 })).total).toBe(1)
    await expect(createStorageScan(deps, { storageId: 'missing', requestedByUserId: 'admin' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
    await expect(
      createStorageScan({ ...deps, storagesRepo: undefined } as Deps, {
        storageId: 'storage-1',
        requestedByUserId: 'admin',
      }),
    ).rejects.toBeInstanceOf(ResourceUnavailableError)
  })

  it('removes the files a storage no longer holds, and says how many [spec: library/scan-removes-gone-files]', async () => {
    const files = new Map<string, LibraryFileRecord>([
      ['Airkino/Movies/Gone.mkv', filedFile('f-gone', 'Airkino/Movies/Gone.mkv', 5)],
    ])
    const { deps, inbox } = await depsWith(
      [{ files: [file('Airkino/Movies/Kept.mkv')], cursor: null }],
      undefined,
      'Airkino',
    )
    vi.mocked(deps.libraryCatalog.filesOf).mockImplementation(async () => [...files.values()])
    vi.mocked(deps.libraryCatalog.file).mockImplementation(async (_placement, object) => {
      const seen = filedFile('f-kept', object.key, 150)
      files.set(object.key, seen)
      return seen
    })
    vi.mocked(deps.libraryCatalog.removeFile).mockImplementation(async (id) => {
      const found = [...files.values()].find((file) => file.id === id) ?? null
      if (found) files.delete(found.key)
      return found
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' }, 100)
    expect(await processStorageScan(deps, scan.id)).toBe(false)

    expect([...files.keys()]).toEqual(['Airkino/Movies/Kept.mkv'])
    expect(deps.libraryCatalog.removeFile).toHaveBeenCalledWith('f-gone')
    expect(deps.events.publish).toHaveBeenCalledWith({
      name: 'file.removed',
      payload: { fileId: 'f-gone', itemId: 'item-f-gone' },
    })
    expect(inbox.rows[0]?.payload).toMatchObject({ scan: { added: 1, updated: 0, removed: 1 } })
  })

  it('keeps the files a scan could not read this time [spec: library/scan-removes-after-a-full-listing]', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async (_deps, source) => {
      if (source.from === 'scan' && source.path.includes('Old Bad')) throw new Error('TMDB down')
      return PLACEMENT
    })
    const { deps, scanFiles } = await depsWith(
      [{ files: [file('Airkino/Movies/Old Bad.mkv')], cursor: null }],
      locate,
      'Airkino',
    )
    const filed = new Map<string, LibraryFileRecord>([
      ['Airkino/Movies/Old Bad.mkv', filedFile('f-bad', 'Airkino/Movies/Old Bad.mkv', 5)],
    ])
    vi.mocked(deps.libraryCatalog.filesOf).mockImplementation(async () => [...filed.values()])
    vi.mocked(deps.libraryCatalog.markFileSeen).mockImplementation(async (_storageId, key) => {
      const found = filed.get(key)
      if (found) filed.set(key, { ...found, updatedAt: 150 })
    })
    vi.mocked(deps.libraryCatalog.removeFile).mockImplementation(async (id) => {
      const found = [...filed.values()].find((file) => file.id === id) ?? null
      if (found) filed.delete(found.key)
      return found
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' }, 100)
    expect(await processStorageScan(deps, scan.id)).toBe(false)

    expect(deps.libraryCatalog.markFileSeen).toHaveBeenCalledWith(
      'storage-1',
      'Airkino/Movies/Old Bad.mkv',
      expect.any(Number),
    )
    expect([...filed.keys()]).toEqual(['Airkino/Movies/Old Bad.mkv'])
    expect(scanFiles.rows.size).toBe(0)
  })

  it('leaves a filed file filed when the scan can no longer identify it, and reports it [spec: library/scan-keeps-filed-files]', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async () => null)
    const { deps, scanFiles } = await depsWith(
      [{ files: [file('Airkino/Movies/Old Film.mkv')], cursor: null }],
      locate,
      'Airkino',
    )
    const filed = new Map<string, LibraryFileRecord>([
      ['Airkino/Movies/Old Film.mkv', filedFile('f-old', 'Airkino/Movies/Old Film.mkv', 5)],
    ])
    vi.mocked(deps.libraryCatalog.filesOf).mockImplementation(async () => [...filed.values()])
    vi.mocked(deps.libraryCatalog.markFileSeen).mockImplementation(async (_storageId, key) => {
      const found = filed.get(key)
      if (found) filed.set(key, { ...found, updatedAt: 150 })
    })
    vi.mocked(deps.libraryCatalog.removeFile).mockImplementation(async (id) => {
      const found = [...filed.values()].find((entry) => entry.id === id) ?? null
      if (found) filed.delete(found.key)
      return found
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' }, 100)
    expect(await processStorageScan(deps, scan.id)).toBe(false)

    expect(locate).toHaveBeenCalled()
    expect([...filed.keys()]).toEqual(['Airkino/Movies/Old Film.mkv'])
    expect(deps.libraryCatalog.file).not.toHaveBeenCalled()
    expect(deps.libraryCatalog.removeFile).not.toHaveBeenCalled()
    expect(deps.events.publish).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'file.removed' }))
    expect(scanFiles.rows.get('Airkino/Movies/Old Film.mkv')).toMatchObject({
      status: 'unidentified',
      reason: 'no_match',
    })
  })

  it('empties the library when the storage lists nothing, since an unreachable one fails the scan instead [spec: library/scan-removes-gone-files]', async () => {
    const { deps } = await depsWith([{ files: [], cursor: null }])
    vi.mocked(deps.libraryCatalog.filesOf).mockResolvedValue([filedFile('f-gone', 'Movies/Gone.mkv', 5)])
    vi.mocked(deps.libraryCatalog.removeFile).mockImplementation(async (id) =>
      id === 'f-gone' ? filedFile('f-gone', 'Movies/Gone.mkv', 5) : null,
    )
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' }, 100)
    expect(await processStorageScan(deps, scan.id)).toBe(false)

    expect(deps.libraryCatalog.removeFile).toHaveBeenCalledWith('f-gone')
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'completed' })
  })

  it('keeps every file when the listing itself fails, so a storage that cannot be read empties no library [spec: library/scan-removes-after-a-full-listing]', async () => {
    const { deps } = await depsWith([new Error('503 from storage')])
    vi.mocked(deps.libraryCatalog.filesOf).mockResolvedValue([filedFile('f-gone', 'Movies/Gone.mkv', 5)])
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' }, 100)
    expect(await processStorageScan(deps, scan.id)).toBe(false)

    expect(deps.libraryCatalog.removeFile).not.toHaveBeenCalled()
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'failed' })
  })

  it('keeps every file while the listing has not ended [spec: library/scan-removes-after-a-full-listing]', async () => {
    const { deps } = await depsWith([{ files: [file('Movies/Kept.mkv')], cursor: 'page-2' }])
    vi.mocked(deps.libraryCatalog.filesOf).mockResolvedValue([filedFile('f-gone', 'Movies/Gone.mkv', 5)])
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' }, 100)

    expect(await processStorageScan(deps, scan.id)).toBe(true)
    expect(deps.libraryCatalog.removeFile).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
  })

  it('never reconciles pending files from a change feed or a failed snapshot publication', async () => {
    const { deps, storage } = await depsWith([{ files: [], cursor: null }])
    const gateway = deps.storageGateways!.s3!
    gateway.startChanges = async () => 'start'
    gateway.readChanges = async () => ({ changes: [], checkpoint: 'end' })
    deps.libraryCatalog.scanIndex = {
      read: async () => ({ checkpoint: 'old', entries: [] }),
      invalidate: vi.fn(),
      advance: vi.fn(),
      stage: vi.fn(async () => []),
      commit: vi.fn().mockRejectedValue(new Error('publication interrupted')),
    }
    const input = { storageId: storage.id, requestedByUserId: 'admin' }
    const changes = await createStorageScan(deps, input)
    await processStorageScan(deps, changes.id)
    expect(await getStorageScan(deps, changes.id)).toMatchObject({ status: 'completed', strategy: 'changes' })
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
    const full = await createStorageScan(deps, { ...input, mode: 'full' })
    await processStorageScan(deps, full.id)
    expect(deps.libraryCatalog.scanIndex.commit).toHaveBeenCalledOnce()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
  })

  it('keeps verified manual matches on a full scan but still offers ambiguous automatic matches', async () => {
    const manual = { ...file('Movies/Old manual.mkv'), revision: 'v1' }
    const automatic = { ...file('Movies/Old automatic.mkv'), revision: 'v1' }
    const locate = vi.fn<LibraryKind['locate']>(async () => null)
    const { deps, storage, scanFiles } = await depsWith([{ files: [manual, automatic], cursor: null }], locate)
    vi.mocked(deps.unidentifiedFilesRepo.markListed).mockResolvedValue(
      new Map([[manual.key, { id: 'manual', revision: 'v1', sizeBytes: manual.sizeBytes }]]),
    )
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin', mode: 'full' })
    await processStorageScan(deps, scan.id)
    expect(locate).toHaveBeenCalledOnce()
    expect([...scanFiles.rows.keys()]).toEqual([automatic.key])
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      skippedCount: 1,
      unidentifiedCount: 1,
      removedCount: 0,
    })
    expect(deps.libraryCatalog.markFileSeen).toHaveBeenCalledWith(storage.id, manual.key, expect.any(Number))
    expect(deps.libraryCatalog.removeFile).not.toHaveBeenCalled()
  })

  it('files the media of each page under the storage root, counting outcomes, until the listing ends', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async (_deps, source) => {
      if (source.from === 'scan' && source.path.includes('Bad')) throw new Error('no match')
      return PLACEMENT
    })
    const { deps, jobsRepo, jobQueue, listFiles } = await depsWith(
      [
        {
          files: [
            file('Airtrove/Media/A.mkv'),
            file('Airtrove/Media/A.srt'),
            file('Airtrove/Media/Bad.srt'),
            file('Airtrove/Media/a.nfo'),
          ],
          cursor: 'page-2',
        },
        { files: [file('Airtrove/Media/Old.mkv'), file('Airtrove/Media/Bad.mkv')], cursor: null },
      ],
      locate,
      '//Airtrove/Media//',
    )
    vi.mocked(deps.libraryCatalog.fileSubtitle).mockImplementation(async (object) => {
      if (object.key.includes('Bad.srt')) throw new Error('subtitle failed')
    })
    let clock = 10
    const now = () => clock++
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 1)

    expect(await processStorageScan(deps, scan.id, now)).toBe(true)
    expect(listFiles).toHaveBeenCalledWith(expect.objectContaining({ prefix: '//Airtrove/Media//' }), {
      path: 'Airtrove/Media',
      cursor: null,
    })
    expect(deps.libraryCatalog.fileSubtitle).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'Airtrove/Media/A.srt' }),
    )
    expect(jobsRepo.rows.get(scan.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      progress: {
        cursor: 'page-2',
        addedCount: 1,
        failedCount: 1,
        unidentifiedCount: 0,
        lastError: 'Airtrove/Media/Bad.srt: subtitle failed',
      },
    })
    expect(jobQueue.sent).toEqual([{ jobId: scan.id }, { jobId: scan.id }])
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'queued', addedCount: 1 })
    expect(await processStorageScan(deps, scan.id, now)).toBe(false)
    expect(jobsRepo.rows.get(scan.id)?.progress).toMatchObject({ cursor: null })
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'completed',
      addedCount: 1,
      updatedCount: 1,
      failedCount: 2,
      unidentifiedCount: 0,
      lastError: 'Airtrove/Media/Bad.mkv: no match',
    })
    expect((await getStorageScan(deps, scan.id))?.finishedAt).not.toBeNull()
    expect(locate).toHaveBeenCalledWith(deps, {
      from: 'scan',
      collectionType: 'movies',
      path: 'Airtrove/Media/A.mkv',
      root: 'Airtrove/Media',
      media: null,
      memo: expect.any(Map),
    })
    expect(deps.libraryCatalog.file).toHaveBeenCalledWith(PLACEMENT, {
      storageId: 'storage-1',
      key: 'Airtrove/Media/A.mkv',
      path: 'Airtrove/Media/A.mkv',
      name: 'A.mkv',
      sizeBytes: 10,
    })
    expect(await processStorageScan(deps, scan.id, now)).toBe(false)
  })

  it('keeps each file it could not identify, and does not offer a skipped one again [spec: library/scan-keeps-unidentified]', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async (_deps, source) => {
      const path = source.from === 'scan' ? source.path : ''
      if (path.includes('Bad')) throw new Error('TMDB down')
      return path.includes('Mystery') ? null : PLACEMENT
    })
    const page = () => ({
      files: [file('Movies/Known.mkv'), file('Movies/Mystery.mkv'), file('Movies/Bad.mkv'), file('Movies/x.nfo')],
      cursor: null,
    })
    const { deps, scanFiles, listFiles } = await depsWith([page(), page()], locate)
    const scan = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin',
    })
    expect(await processStorageScan(deps, scan.id)).toBe(false)
    expect(listFiles).toHaveBeenCalledWith(expect.objectContaining({ prefix: null }), { path: '', cursor: null })

    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 1, failedCount: 1, unidentifiedCount: 1 })
    expect([...scanFiles.rows.values()]).toEqual([
      expect.objectContaining({
        scanId: scan.id,
        objectKey: 'Movies/Mystery.mkv',
        path: 'Movies/Mystery.mkv',
        name: 'Mystery.mkv',
        collectionType: 'movies',
        status: 'unidentified',
        reason: 'no_match',
        error: null,
        guess: { title: 'Mystery.mkv', creator: null, year: null, seasonNumber: null, episodeNumber: null },
      }),
      expect.objectContaining({ objectKey: 'Movies/Bad.mkv', reason: 'failed', error: 'TMDB down' }),
    ])

    const mystery = scanFiles.rows.get('Movies/Mystery.mkv') as StorageScanFileRecord
    scanFiles.rows.set(mystery.objectKey, { ...mystery, status: 'skipped' })
    const again = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin',
    })
    await processStorageScan(deps, again.id)
    expect(await getStorageScan(deps, again.id)).toMatchObject({ unidentifiedCount: 0, failedCount: 1 })
    expect(scanFiles.rows.get('Movies/Mystery.mkv')?.status).toBe('skipped')
  })

  it('records what the storage reports about a video, and whether TMDB has a likely match for its name', async () => {
    const media = {
      width: 1920,
      height: 800,
      durationSeconds: 7500,
      videoCodec: 'H264',
      audioCodec: 'DTS',
      audioChannels: 6,
    }
    const { deps, scanFiles } = await depsWith(
      [
        {
          files: [
            { ...file('Movies/Zone of Interest.mkv'), media },
            file('Movies/Unknown Thing.mkv'),
            file('Movies/Down.mkv'),
          ],
          cursor: null,
        },
      ],
      vi.fn(async () => null),
    )
    const search = vi.fn(async (_source: unknown, title: string) => {
      if (title === 'Down.mkv') throw new Error('TMDB down')
      return [
        {
          id: title === 'Zone of Interest.mkv' ? 467244 : 1,
          kind: 'movie' as const,
          title: title === 'Zone of Interest.mkv' ? 'Zone of Interest.mkv' : 'Something else',
          originalTitle: '',
          overview: '',
          posterUrl: null,
          backdropUrl: null,
          releaseYear: '2023',
          rating: null,
          genres: [],
        },
      ]
    })
    const scan = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin',
    })
    await processStorageScan({ ...deps, mediaProvider: { search } } as unknown as Deps, scan.id)

    expect(scanFiles.rows.get('Movies/Zone of Interest.mkv')).toMatchObject({ guessed: true, media })
    expect(scanFiles.rows.get('Movies/Unknown Thing.mkv')).toMatchObject({ guessed: false, media: null })
    expect(scanFiles.rows.get('Movies/Down.mkv')).toMatchObject({ guessed: false })
  })

  it('fails the scan when the listing fails, and ignores an unknown scan', async () => {
    const { deps, jobsRepo } = await depsWith([new Error('403 from storage')])
    const scan = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin',
    })
    expect(await processStorageScan(deps, scan.id)).toBe(false)
    expect(jobsRepo.rows.get(scan.id)).toMatchObject({ status: 'failed', error: '403 from storage' })
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'failed', lastError: '403 from storage' })
    expect(await processStorageScan(deps, 'missing')).toBe(false)
    expect(await getStorageScan(deps, 'missing')).toBeNull()
  })

  it('leaves a scan another delivery holds, and takes it over once that lease expired', async () => {
    const { deps, jobsRepo, listFiles } = await depsWith([{ files: [file('Movies/A.mkv')], cursor: null }])
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 0)
    expect(await jobsRepo.claim(scan.id, 'stopped-worker', 1, 1 + JOB_LEASE_MS)).not.toBeNull()
    expect(await processStorageScan(deps, scan.id, () => JOB_LEASE_MS)).toBe(false)
    expect(listFiles).not.toHaveBeenCalled()
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'running', addedCount: 0 })

    expect(await processStorageScan(deps, scan.id, () => JOB_LEASE_MS + 2)).toBe(false)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'completed', addedCount: 1 })
    expect(jobsRepo.rows.get(scan.id)).toMatchObject({ attempts: 2 })
  })

  it('wakes again the scans whose queue message was lost or whose worker went away', async () => {
    const { deps, jobsRepo, jobQueue } = await depsWith([])
    const create = (storageId: string) => createStorageScan(deps, { storageId, requestedByUserId: 'admin' }, 0)
    deps.storagesRepo!.getEnabled = async (id) => ({ ...(await storageRecord()), id })
    const [lost, abandoned, held] = [await create('lost'), await create('abandoned'), await create('held')]
    await jobsRepo.claim(abandoned.id, 'stopped-worker', 0, JOB_LEASE_MS)
    await jobsRepo.claim(held.id, 'working', 0, 2 * 60 * 60 * 1000)
    jobQueue.sent.length = 0
    expect(await recoverJobs(deps, 'storage_scan', 60 * 60 * 1000)).toBe(2)
    expect(jobQueue.sent.map((message) => message.jobId).sort()).toEqual([lost.id, abandoned.id].sort())
  })

  it('takes up a scan whose worker stopped after page 1 without listing page 1 again [spec: background-tasks/stopped-scan-resumed]', async () => {
    const { deps, jobsRepo, jobQueue, listFiles } = await depsWith([
      { files: [file('Movies/A.mkv'), file('Movies/B.mkv')], cursor: 'page-2' },
      { files: [file('Movies/C.mkv'), file('Movies/D.mkv')], cursor: null },
    ])
    const base = 1_000_000
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, base)
    expect(await processStorageScan(deps, scan.id, () => base)).toBe(true)
    const page1 = jobsRepo.rows.get(scan.id)!.progress as Record<string, unknown>
    expect(page1).toMatchObject({ cursor: 'page-2', addedCount: 2, processedCount: 2 })
    expect(await jobsRepo.claim(scan.id, 'stopped-worker', base + 1, base + 1 + JOB_LEASE_MS)).not.toBeNull()
    await jobsRepo.reportProgress(
      scan.id,
      'stopped-worker',
      { ...page1, preview: { ...page1, addedCount: 3 } },
      base + 2,
    )
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'running', addedCount: 3 })
    jobQueue.sent.length = 0
    const after = base + 1 + JOB_LEASE_MS + 1
    expect(await recoverJobs(deps, 'storage_scan', after)).toBe(1)
    expect(jobQueue.sent).toEqual([{ jobId: scan.id, delaySeconds: undefined }])
    expect(await processStorageScan(deps, scan.id, () => after)).toBe(false)
    expect(listFiles).toHaveBeenCalledTimes(2)
    expect(listFiles).toHaveBeenNthCalledWith(2, expect.objectContaining({ prefix: null }), {
      path: '',
      cursor: 'page-2',
    })
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'completed',
      addedCount: 4,
      processedCount: 4,
      skippedCount: 0,
    })
  })

  it('wakes a dead scan when an administrator starts a scan of that storage [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, jobsRepo, jobQueue } = await depsWith([{ files: [file('Movies/A.mkv')], cursor: null }])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const scan = await createStorageScan(deps, input, base)
    expect(await jobsRepo.claim(scan.id, 'stopped-worker', base, base + JOB_LEASE_MS)).not.toBeNull()
    jobQueue.sent.length = 0
    const after = base + JOB_LEASE_MS + 1
    const again = await createStorageScan(deps, input, after)
    expect(again.id).toBe(scan.id)
    expect(jobQueue.sent).toEqual([{ jobId: scan.id, delaySeconds: undefined }])
    expect([...jobsRepo.rows.values()].filter((job) => job.kind === 'storage_scan')).toHaveLength(1)
    expect(await processStorageScan(deps, scan.id, () => after)).toBe(false)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'completed', addedCount: 1 })
  })

  it('leaves a live running scan alone when an administrator starts a scan of that storage [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, jobsRepo, jobQueue } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const scan = await createStorageScan(deps, input, base)
    expect(await jobsRepo.claim(scan.id, 'working', base, base + JOB_LEASE_MS)).not.toBeNull()
    jobQueue.sent.length = 0
    const again = await createStorageScan(deps, input, base + 1)
    expect(again.id).toBe(scan.id)
    expect(jobQueue.sent).toEqual([])
    expect(jobsRepo.rows.get(scan.id)).toMatchObject({ status: 'running', leaseOwner: 'working' })
  })

  it('keeps a dead scan running when the queue refuses to wake it, and wakes it on the next start [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, jobsRepo, jobQueue } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const scan = await createStorageScan(deps, input, base)
    await jobsRepo.claim(scan.id, 'stopped-worker', base, base + JOB_LEASE_MS)
    jobQueue.sent.length = 0
    const after = base + JOB_LEASE_MS + 1
    vi.spyOn(jobQueue, 'send').mockRejectedValueOnce(new Error('offline'))
    await expect(createStorageScan(deps, input, after)).rejects.toThrow()
    expect(jobsRepo.rows.get(scan.id)).toMatchObject({ status: 'running', error: null })
    const again = await createStorageScan(deps, input, after + 1)
    expect(again.id).toBe(scan.id)
    expect(jobQueue.sent.map((message) => message.jobId)).toEqual([scan.id])
  })

  it('cancels a dead scan at once without listing or removing files, and lets a new scan start [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, jobsRepo, jobQueue, listFiles } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const scan = await createStorageScan(deps, input, base)
    await jobsRepo.claim(scan.id, 'stopped-worker', base, base + JOB_LEASE_MS)
    jobQueue.sent.length = 0
    const after = base + JOB_LEASE_MS + 1
    expect(await cancelStorageScan(deps, scan.id, after)).toBe('accepted')
    expect(jobQueue.sent).toEqual([{ jobId: scan.id, delaySeconds: undefined }])
    expect(await processStorageScan(deps, scan.id, () => after)).toBe(false)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'cancelled' })
    expect(listFiles).not.toHaveBeenCalled()
    expect(deps.libraryCatalog.filesOf).not.toHaveBeenCalled()
    expect(deps.unidentifiedFilesRepo.forgetMissing).not.toHaveBeenCalled()
    const next = await createStorageScan(deps, input, after + 1)
    expect(next.id).not.toBe(scan.id)
  })

  it('wakes a dead scan whose cancellation was already requested [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, jobsRepo, jobQueue } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const scan = await createStorageScan(deps, input, base)
    await jobsRepo.claim(scan.id, 'stopped-worker', base, base + JOB_LEASE_MS)
    jobQueue.sent.length = 0
    expect(await cancelStorageScan(deps, scan.id, base + 1)).toBe('accepted')
    expect(jobQueue.sent).toEqual([])
    const after = base + JOB_LEASE_MS + 1
    expect(await cancelStorageScan(deps, scan.id, after)).toBe('accepted')
    expect(jobQueue.sent).toEqual([{ jobId: scan.id, delaySeconds: undefined }])
  })

  it('leaves a live running scan in place when it is canceled [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, jobsRepo, jobQueue } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const scan = await createStorageScan(deps, input, base)
    await jobsRepo.claim(scan.id, 'working', base, base + JOB_LEASE_MS)
    jobQueue.sent.length = 0
    expect(await cancelStorageScan(deps, scan.id, base + 1)).toBe('accepted')
    expect(jobQueue.sent).toEqual([])
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ status: 'running', cancelRequested: true })
  })

  it('closes a finished scan without waking it, and closes a dead finalizing scan while waking it [spec: background-tasks/stopped-scan-woken]', async () => {
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const base = 1_000_000
    const finished = await depsWith([{ files: [], cursor: null }])
    const done = await createStorageScan(finished.deps, input, base)
    await processStorageScan(finished.deps, done.id, () => base)
    finished.jobQueue.sent.length = 0
    expect(await cancelStorageScan(finished.deps, done.id, base + 1)).toBe('closed')
    expect(finished.jobQueue.sent).toEqual([])

    const finalizing = await depsWith([])
    const scan = await createStorageScan(finalizing.deps, input, base)
    expect(await finalizing.jobsRepo.claim(scan.id, 'worker', base, base + JOB_LEASE_MS)).not.toBeNull()
    const payload = (finalizing.jobsRepo.rows.get(scan.id) as Job).payload
    expect(
      await finalizing.jobsRepo.replaceActivePayload(
        scan.id,
        payload,
        { ...(payload as object), finalizing: true },
        'worker',
      ),
    ).not.toBeNull()
    finalizing.jobQueue.sent.length = 0
    const after = base + JOB_LEASE_MS + 1
    expect(await cancelStorageScan(finalizing.deps, scan.id, after)).toBe('closed')
    expect(finalizing.jobQueue.sent).toEqual([{ jobId: scan.id, delaySeconds: undefined }])
    const stored = (finalizing.jobsRepo.rows.get(scan.id) as Job).payload as {
      finalizing?: boolean
      cancelRequested?: boolean
    }
    expect(stored.finalizing).toBe(true)
    expect(stored.cancelRequested).toBeFalsy()
  })

  it('fails a scan stopped at every start as interrupted, not with an old file error, and lets another scan start [spec: background-tasks/stopped-scan-resumed]', async () => {
    const { deps, jobsRepo } = await depsWith([])
    const input = { storageId: 'storage-1', requestedByUserId: 'admin' }
    const scan = await createStorageScan(deps, input, 0)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let clock = 0
    for (let start = 1; start <= JOB_MAX_ATTEMPTS; start += 1) {
      expect(await jobsRepo.claim(scan.id, `stopped-${start}`, clock, clock + JOB_LEASE_MS)).not.toBeNull()
      if (start === JOB_MAX_ATTEMPTS) {
        await jobsRepo.reportProgress(
          scan.id,
          `stopped-${start}`,
          {
            cursor: 'page-2',
            processedCount: 1,
            skippedCount: 0,
            addedCount: 1,
            updatedCount: 0,
            failedCount: 1,
            unidentifiedCount: 0,
            removedCount: 0,
            lastError: 'Movies/Bad.mkv: TMDB down',
          },
          clock,
        )
      }
      clock += JOB_LEASE_MS + 1
    }
    await processStorageScan(deps, scan.id, () => clock)
    const record = await getStorageScan(deps, scan.id)
    expect(record).toMatchObject({
      status: 'failed',
      lastError: 'The scan was interrupted too many times. Start another scan.',
    })
    expect(record?.lastError).not.toBe('interrupted')
    expect(record?.lastError).not.toContain('TMDB down')
    expect(jobsRepo.rows.get(scan.id)?.error).toBe('interrupted')
    expect(error).toHaveBeenCalled()
    const next = await createStorageScan(deps, input, clock + 1)
    expect(next.id).not.toBe(scan.id)
  })

  it('keeps a file error as lastError on a completed or still running scan [spec: background-tasks/stopped-scan-resumed]', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async () => {
      throw new Error('TMDB down')
    })
    const { deps } = await depsWith([{ files: [file('Movies/Bad.mkv')], cursor: null }], locate)
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 100)
    await processStorageScan(deps, scan.id, () => 100)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'completed',
      failedCount: 1,
      lastError: 'Movies/Bad.mkv: TMDB down',
    })

    const running = await depsWith([])
    const held = await createStorageScan(running.deps, { storageId: 'storage-1', requestedByUserId: 'admin' }, 100)
    expect(await running.jobsRepo.claim(held.id, 'working', 100, 100 + JOB_LEASE_MS)).not.toBeNull()
    await running.jobsRepo.reportProgress(
      held.id,
      'working',
      {
        cursor: 'page-2',
        processedCount: 1,
        skippedCount: 0,
        addedCount: 0,
        updatedCount: 0,
        failedCount: 1,
        unidentifiedCount: 0,
        removedCount: 0,
        lastError: 'Movies/Bad.mkv: TMDB down',
      },
      101,
    )
    expect(await getStorageScan(running.deps, held.id)).toMatchObject({
      status: 'running',
      lastError: 'Movies/Bad.mkv: TMDB down',
    })
  })

  it('files an album folder whose title differs in punctuation, searching once per folder [spec: library/scan-music-and-books]', async () => {
    const { deps, scanFiles } = await depsWith(
      [
        {
          files: [
            file('Airtrove/Music/Radiohead/OK.Computer/01 Airbag.flac'),
            file('Airtrove/Music/Radiohead/OK.Computer/02 Paranoid Android.flac'),
            file('Airtrove/Music/Radiohead/OK.Computer/cover.jpg'),
            file('Airtrove/Music/Nobody/Unknown Album/01 Song.flac'),
          ],
          cursor: null,
        },
      ],
      undefined,
      'Airtrove',
    )
    const albums = vi.fn(async (input: { q?: string; artist?: string }) => ({
      results:
        input.q === 'OK.Computer'
          ? [
              {
                albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
                title: 'OK Computer',
                names: [{ value: 'OK Computer', primary: true }],
                artist: 'Radiohead',
                artists: [{ name: 'Radiohead' }],
                releaseYear: '1997',
              },
            ]
          : [],
      page: 1,
      totalPages: 1,
      totalResults: 0,
    }))
    const detail = musicDetails()
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      composedMusicSearch: { albums },
      musicSearchBatch: batched(albums),
      musicDetail: { album: detail },
      musicLibraryRepo: { findAlbum: async () => null },
    })
    const scan = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin-1',
    })
    await processStorageScan(deps, scan.id)

    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 2, unidentifiedCount: 1, failedCount: 0 })
    const filed = vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement)
    expect(filed.map((placement) => [placement.collection, placement.items.at(-1)?.card?.title])).toEqual([
      ['music', 'Airbag'],
      ['music', 'Paranoid Android'],
    ])
    expect(detail).toHaveBeenCalledOnce()
    expect(albums.mock.calls.map(([input]) => [input.q, input.artist])).toEqual([
      ['OK.Computer', 'Radiohead'],
      ['Unknown Album', 'Nobody'],
      ['Unknown Album', undefined],
    ])
    expect([...scanFiles.rows.values()]).toEqual([
      expect.objectContaining({
        path: 'Airtrove/Music/Nobody/Unknown Album/01 Song.flac',
        collectionType: 'music',
        guess: { title: 'Unknown Album', creator: 'Nobody', year: null, seasonNumber: null, episodeNumber: null },
        guessed: false,
      }),
    ])
  })

  const okComputer = {
    albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
    title: 'OK Computer',
    names: [{ value: 'OK Computer', primary: true }],
    artist: 'Radiohead',
    artists: [{ name: 'Radiohead' }],
    releaseYear: '1997',
  }
  const emptyPage = { results: [], page: 1, totalPages: 1, totalResults: 0 }

  function musicDetails(album = okComputer, tracks = ['Airbag', 'Paranoid Android']) {
    return vi.fn(async () => ({
      ...album,
      idAliases: [],
      externalIds: [{ source: 'musicbrainz', type: 'release-group', id: album.albumId.slice(3) }],
      degraded: false,
      preferredRelease: { mbid: 'release-1' },
      coverArt: {},
      media: [
        {
          position: 1,
          tracks: tracks.map((title, index) => ({
            position: index + 1,
            title,
            lengthMs: null,
            names: index === 0 ? [{ value: '安全气囊' }] : [],
            artists: [{ name: 'Radiohead' }],
          })),
        },
      ],
    }))
  }

  async function scanAlbums(files: string[], search: { composedMusicSearch: unknown; musicSearchBatch: unknown }) {
    const { deps } = await depsWith([{ files: files.map(file), cursor: null }], undefined, 'Airtrove')
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      ...search,
      musicDetail: { album: musicDetails() },
      musicLibraryRepo: { findAlbum: async () => null },
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)
    return getStorageScan(deps, scan.id)
  }

  it('uses the track aliases and lead supplied by the selected edition [spec: music/get/filing/track-credits]', async () => {
    const albums = async () => ({ ...emptyPage, results: [okComputer] })
    const scan = await scanAlbums(['Airtrove/Music/Radiohead/OK Computer (1997)/01 Radiohead, Guest - 安全气囊.flac'], {
      composedMusicSearch: { albums },
      musicSearchBatch: batched(albums),
    })
    expect(scan).toMatchObject({ addedCount: 1, unidentifiedCount: 0, failedCount: 0 })
  })

  it('checks every file against the album even when its folder was matched [spec: library/scan-music-and-books]', async () => {
    const albums = async () => ({ ...emptyPage, results: [okComputer] })
    const files = [
      '01 - Airbag.flac',
      '01. Nine Inch Nails - Intro.flac',
      '01 - Other Artist - Airbag.flac',
      'Radiohead - 02 - Paranoid Android.flac',
      '01 - Airbag (Karaoke Version).flac',
      '01.flac',
      '02 - Paranoid Android Demo.flac',
    ]
    const scan = await scanAlbums(
      files.map((name) => `Airtrove/Music/Radiohead/OK Computer (1997)/${name}`),
      {
        composedMusicSearch: { albums },
        musicSearchBatch: batched(albums),
      },
    )
    expect(scan).toMatchObject({ addedCount: 2, unidentifiedCount: 5, failedCount: 0 })
  })

  it('reads a page’s album folders in one batch instead of one search per album [spec: library/scan-music-and-books]', async () => {
    const albums = vi.fn(async () => emptyPage)
    const albumsBatch = vi.fn(async (inputs: readonly { q?: string }[]) =>
      inputs.map((input) => (input.q === 'OK Computer' ? { ...emptyPage, results: [okComputer] } : emptyPage)),
    )
    const scan = await scanAlbums(
      [
        'Airtrove/Music/Radiohead/OK Computer/01 Airbag.flac',
        'Airtrove/Music/Radiohead/OK Computer/02 Paranoid Android.flac',
        'Airtrove/Music/Nobody/Unknown Album/01 Song.flac',
      ],
      {
        composedMusicSearch: { albums, artists: vi.fn(), songs: vi.fn() },
        musicSearchBatch: { albums: albumsBatch, artists: noArtists },
      },
    )

    expect(scan).toMatchObject({ addedCount: 2, unidentifiedCount: 1, failedCount: 0 })
    expect(albumsBatch.mock.calls.map(([inputs]) => inputs)).toEqual([
      [
        { q: 'OK Computer', page: 1, pageSize: 10, artist: 'Radiohead' },
        { q: 'Unknown Album', page: 1, pageSize: 10, artist: 'Nobody' },
      ],
      [{ q: 'Unknown Album', page: 1, pageSize: 10 }],
    ])
    expect(albums).not.toHaveBeenCalled()
  })

  it('searches one folder at a time when the batch could not read the page, and the scan still files it [spec: library/scan-music-and-books]', async () => {
    const albums = vi.fn(async (input: { q?: string }) => ({
      ...emptyPage,
      results: input.q === 'OK Computer' ? [okComputer] : [],
    }))
    const albumsBatch = vi.fn(async (inputs: readonly unknown[]) => inputs.map(() => null))
    const scan = await scanAlbums(['Airtrove/Music/Radiohead/OK Computer/01 Airbag.flac'], {
      composedMusicSearch: { albums, artists: vi.fn(), songs: vi.fn() },
      musicSearchBatch: { albums: albumsBatch },
    })

    expect(scan).toMatchObject({ addedCount: 1, unidentifiedCount: 0, failedCount: 0 })
    expect(albums.mock.calls.map(([input]) => input)).toEqual([
      { q: 'OK Computer', page: 1, pageSize: 10, artist: 'Radiohead' },
    ])
  })

  it.each([
    {
      outcome: 'files a Chinese album when the catalog supplies the folder spelling',
      aliases: [{ value: '后青春期的诗' }],
      filed: true,
    },
    {
      outcome: 'files a Chinese album whose folder spelling differs only by the Chinese writing',
      aliases: [],
      filed: true,
    },
  ])('$outcome [spec: library/scan-music-and-books]', async ({ aliases, filed }) => {
    const path = 'Music/五月天/后青春期的诗 (2008)/01 突然好想你.flac'
    const { deps, scanFiles } = await depsWith([{ files: [file(path)], cursor: null }])
    const releaseGroupMbid = 'b1392450-e666-3926-a536-22c65f834433'
    const albums = async () => ({
      results: [
        {
          albumId: `mb-${releaseGroupMbid}`,
          title: '後青春期的詩',
          names: [{ value: '後青春期的詩', primary: true }, ...aliases],
          artist: '五月天',
          artists: [{ name: '五月天' }],
          releaseYear: '2008',
        },
      ],
      page: 1,
      totalPages: 1,
      totalResults: 1,
    })
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      composedMusicSearch: { albums },
      musicSearchBatch: batched(albums),
      musicDetail: {
        album: musicDetails({ ...okComputer, title: '後青春期的詩', artist: '五月天', artists: [{ name: '五月天' }] }, [
          '突然好想你',
        ]),
      },
      musicLibraryRepo: { findAlbum: async () => null },
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)

    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      addedCount: filed ? 1 : 0,
      unidentifiedCount: filed ? 0 : 1,
      failedCount: 0,
    })
    expect(scanFiles.rows.get(path)).toEqual(filed ? undefined : expect.objectContaining({ guessed: false }))
  })

  it('files an album the catalog marks degraded while it lists its tracks [spec: library/scan-music-and-books]', async () => {
    const albumDetail = (preferred: boolean) => ({
      degraded: true,
      albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
      idAliases: [],
      externalIds: [{ source: 'musicbrainz', type: 'release-group', id: 'b1392450-e666-3926-a536-22c65f834433' }],
      title: 'OK Computer',
      artist: 'Radiohead',
      artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
      releaseYear: '1997',
      genres: [],
      coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
      preferredRelease: preferred ? { mbid: 'release-1', title: 'OK Computer', date: '1997-05-21' } : null,
      media: preferred
        ? [
            {
              position: 1,
              title: null,
              format: 'CD',
              trackCount: 2,
              tracks: [
                { position: 1, title: 'Airbag', lengthMs: null, songKey: null, externalIds: [] },
                { position: 2, title: 'Paranoid Android', lengthMs: null, songKey: null, externalIds: [] },
              ],
            },
          ]
        : [],
    })
    const albums = async () => ({
      results: [
        {
          albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
          title: 'OK Computer',
          names: [{ value: 'OK Computer', primary: true }],
          artist: 'Radiohead',
          artists: [{ name: 'Radiohead' }],
          releaseYear: '1997',
        },
      ],
      page: 1,
      totalPages: 1,
      totalResults: 1,
    })
    const scanOf = async (preferred: boolean) => {
      const { deps } = await depsWith(
        [
          {
            files: [
              file('Airtrove/Music/Radiohead/OK Computer/01 Airbag.flac'),
              file('Airtrove/Music/Radiohead/OK Computer/02 Paranoid Android.flac'),
            ],
            cursor: null,
          },
        ],
        undefined,
        'Airtrove',
      )
      Object.assign(deps, {
        scannedFiles: realScannedFiles,
        mediaKinds: testMediaKinds,
        composedMusicSearch: { albums },
        musicSearchBatch: batched(albums),
        musicLibraryRepo: { findAlbum: async () => null },
        musicDetail: { album: async () => albumDetail(preferred) },
      })
      const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
      await processStorageScan(deps, scan.id)
      return getStorageScan(deps, scan.id)
    }

    expect(await scanOf(true)).toMatchObject({ addedCount: 2, unidentifiedCount: 0, failedCount: 0 })
    expect(await scanOf(false)).toMatchObject({ addedCount: 0, unidentifiedCount: 0, failedCount: 2 })
  })

  it('refreshes a held track when the album search answers degraded with the album listed [spec: library/scan-degraded-album-search]', async () => {
    const path = 'Airtrove/Music/Radiohead/OK Computer (1997)/01 - Airbag.flac'
    const withAlbum = async () => ({ ...emptyPage, results: [okComputer] })
    const scanOf = async (degraded: boolean) => {
      const albums = async () => ({ ...(await withAlbum()), degraded })
      const { deps } = await depsWith([{ files: [file(path)], cursor: null }], undefined, 'Airtrove')
      Object.assign(deps, {
        scannedFiles: realScannedFiles,
        mediaKinds: testMediaKinds,
        composedMusicSearch: { albums, artists: vi.fn(), songs: vi.fn() },
        musicSearchBatch: batched(albums),
        musicLibraryRepo: { findAlbum: async () => null },
        musicDetail: { album: musicDetails() },
      })
      deps.libraryCatalog.filedPaths = async () => new Set([path])
      const scan = await createStorageScan(deps, {
        storageId: 'storage-1',
        requestedByUserId: 'admin-1',
        mode: 'full',
      })
      await processStorageScan(deps, scan.id)
      return { deps, scan: await getStorageScan(deps, scan.id) }
    }

    const refreshed = await scanOf(false)
    expect(refreshed.scan).toMatchObject({ updatedCount: 1, failedCount: 0 })
    expect(refreshed.deps.libraryCatalog.file).toHaveBeenCalledOnce()
    expect(refreshed.deps.libraryCatalog.markFileSeen).not.toHaveBeenCalled()

    const degraded = await scanOf(true)
    expect(degraded.scan).toMatchObject({ updatedCount: 1, failedCount: 0 })
    expect(degraded.deps.libraryCatalog.file).toHaveBeenCalledOnce()
    expect(degraded.deps.libraryCatalog.markFileSeen).not.toHaveBeenCalled()

    const empty = await depsWith([{ files: [file(path)], cursor: null }], undefined, 'Airtrove')
    const none = async () => ({ ...emptyPage, degraded: true })
    Object.assign(empty.deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      composedMusicSearch: { albums: none, artists: vi.fn(), songs: vi.fn() },
      musicSearchBatch: batched(none),
      musicLibraryRepo: { findAlbum: async () => null },
      musicDetail: { album: musicDetails() },
    })
    empty.deps.libraryCatalog.filedPaths = async () => new Set([path])
    const kept = await createStorageScan(empty.deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin-1',
      mode: 'full',
    })
    await processStorageScan(empty.deps, kept.id)
    expect(await getStorageScan(empty.deps, kept.id)).toMatchObject({ updatedCount: 0, failedCount: 1 })
    expect(empty.deps.libraryCatalog.file).not.toHaveBeenCalled()
    expect(empty.deps.libraryCatalog.markFileSeen).toHaveBeenCalledWith('storage-1', path, expect.any(Number))
  })

  it('stops offering a file once a later scan files it [spec: library/scan-keeps-unidentified]', async () => {
    let known = false
    const locate = vi.fn<LibraryKind['locate']>(async () => (known ? PLACEMENT : null))
    const { deps, scanFiles } = await depsWith(
      [
        { files: [file('Movies/Late.mkv')], cursor: null },
        { files: [file('Movies/Late.mkv')], cursor: null },
      ],
      locate,
    )
    const scanOnce = async () => {
      const scan = await createStorageScan(deps, {
        storageId: 'storage-1',
        requestedByUserId: 'admin-1',
      })
      await processStorageScan(deps, scan.id)
    }
    await scanOnce()
    expect([...scanFiles.rows.keys()]).toEqual(['Movies/Late.mkv'])
    known = true
    await scanOnce()
    expect(scanFiles.rows.size).toBe(0)
  })

  it('files a numeric title by its author even when searching the author alone finds a biography [spec: library/scan-music-and-books]', async () => {
    const { deps, scanFiles } = await depsWith([{ files: [file('Books/George Orwell - 1984.epub')], cursor: null }])
    const read = vi.fn(async (_kind: string, _path: string, params: URLSearchParams) => {
      const items =
        params.get('q') === '1984 George Orwell'
          ? [
              bookWork({
                airmetaId: 'ol-OL2W',
                work: 'OL2W',
                title: '1984',
                authors: [{ airmetaId: null, id: null, name: 'George Orwell' }],
                firstPublishYear: 1949,
              }),
            ]
          : [bookWork({ airmetaId: 'ol-OL1W', work: 'OL1W', title: 'George Orwell' })]
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    })
    Object.assign(deps, { scannedFiles: realScannedFiles, mediaKinds: testMediaKinds, composedBooks: { read } })
    deps.libraryCatalog.knows = async () => true
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)
    expect(vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement.items[0]?.key)).toMatchObject([
      { type: 'Book', externalId: 'ol-OL2W' },
    ])
    expect(scanFiles.rows.size).toBe(0)
  })

  it.each([
    ['George Orwell', '1984', 'Animal Farm'],
    ['Frank Herbert', 'Dune', 'Dune Messiah'],
  ])('searches and files each standalone audiobook by title and author under %s [spec: library/scan-music-and-books]', async (author, first, second) => {
    const titles = [first, second]
    const files = titles.map((title) => file(`vault/Spoken/${author}/${title}.m4b`))
    const { deps, storage } = await depsWith([{ files, cursor: null }], undefined, '/vault/')
    storage.options.directories = { audiobook: 'Spoken' }
    const works = titles.map((title, i) =>
      bookWork({
        airmetaId: `ol-OL${i + 1}W`,
        title,
        work: `OL${i + 1}W`,
        authors: [{ airmetaId: null, id: null, name: author }],
      }),
    )
    const read = vi.fn(async (_kind: string, _path: string, params: URLSearchParams) => {
      const items = works.filter((work) => params.get('q') === `${work.title} ${author}`)
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    })
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      composedBooks: { read },
    })
    deps.libraryCatalog.knows = async () => true
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)
    expect(read.mock.calls.map(([, , query]) => query.get('q'))).toEqual(titles.map((title) => `${title} ${author}`))
    expect(
      vi
        .mocked(deps.libraryCatalog.file)
        .mock.calls.map(([placement, object]) => [object.name, placement.items[0]?.key]),
    ).toMatchObject([
      [`${first}.m4b`, { type: 'AudioBook', externalId: 'ol-OL1W' }],
      [`${second}.m4b`, { type: 'AudioBook', externalId: 'ol-OL2W' }],
    ])
  })

  it('looks up separate books on a custom shelf and shares only chapter lookups [spec: library/scan-music-and-books]', async () => {
    const paths = ['Dune.m4b', 'Foundation.m4b', 'Dune/01.mp3', 'Dune/02.mp3', 'Unknown.m4b']
    const { deps, scanFiles } = await depsWith([
      { files: paths.map((name) => file(`Media/Local/Spoken/${name}`)), cursor: null },
    ])
    const storage = await storageRecord('/Media/')
    storage.options.directories = { audiobook: 'Local/Spoken' }
    const read = vi.fn(async (_kind: string, _path: string, params: URLSearchParams) => {
      const title = params.get('q')!
      const items =
        title === 'Unknown'
          ? []
          : [
              bookWork({
                title,
                airmetaId: title === 'Dune' ? 'ol-OL1W' : 'ol-OL2W',
                work: title === 'Dune' ? 'OL1W' : 'OL2W',
              }),
            ]
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    })
    Object.assign(deps, {
      storagesRepo: { getEnabled: async () => storage },
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      composedBooks: { read },
      libraryCatalog: { ...deps.libraryCatalog, knows: async () => true },
    })
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)
    expect(read.mock.calls.map(([, , query]) => query.get('q'))).toEqual(['Dune', 'Foundation', 'Dune', 'Unknown'])
    expect(vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement.items[0]?.key)).toMatchObject(
      ['OL1W', 'OL2W', 'OL1W', 'OL1W'].map((work) => ({ type: 'AudioBook', externalId: `ol-${work}` })),
    )
    expect(scanFiles.rows.get('Media/Local/Spoken/Unknown.m4b')).toMatchObject({ guessed: false })
  })

  it('classifies and files films, series, albums, ebooks and audiobooks in one pass under the storage prefix [spec: library/scan-music-and-books]', async () => {
    const { deps, scanFiles, listFiles } = await depsWith(
      [
        {
          files: [
            file('Airtrove/Movies/Inception (2010)/Inception (2010).mkv'),
            file('Airtrove/Movies/Inception (2010)/Inception (2010).srt'),
            file('Airtrove/Movies/Inception (2010)/movie.nfo'),
            file('Airtrove/Series/Severance/Season 1/S01E03.mkv'),
            file('Airtrove/Series/Severance/Season 1/E04.mkv'),
            file('Airtrove/Music/Radiohead/OK Computer/01 Airbag.flac'),
            file('Airtrove/Books/Dune - Frank Herbert.epub'),
            file('Airtrove/Audiobooks/Frank Herbert/Dune/01 - Chapter 1.mp3'),
            file('Airtrove/Books/Mystery Notes.pdf'),
          ],
          cursor: null,
        },
      ],
      undefined,
      'Airtrove',
    )
    const work = {
      airmetaId: 'ol-OL893415W',
      work: 'OL893415W',
      title: 'Dune',
      localizedTitle: null,
      authors: [{ airmetaId: null, id: null, name: 'Frank Herbert' }],
      languages: [],
      firstPublishYear: 1965,
      coverUrl: null,
      isbns13: [],
    }
    const read = vi.fn(async (kind: string, _path: string, params: URLSearchParams) => {
      if (kind === 'work') {
        return {
          ...work,
          requestedId: 'OL893415W',
          degraded: false,
          editions: [],
          subjects: [],
          description: null,
          originalTitle: null,
          thumbnailUrl: null,
          pages: null,
          publisher: null,
          series: null,
          translators: [],
          rating: null,
        }
      }
      const items = params.get('q')?.startsWith('Dune') ? [work] : []
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    })
    const albums = vi.fn(async () => ({
      results: [
        {
          albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
          title: 'OK Computer',
          names: [{ value: 'OK Computer', primary: true }],
          artist: 'Radiohead',
          artists: [{ name: 'Radiohead' }],
          releaseYear: '1997',
        },
      ],
      page: 1,
      totalPages: 1,
      totalResults: 1,
    }))
    const mediaProvider = {
      search: vi.fn(async (_source: unknown, query: string) =>
        query === 'Inception'
          ? [
              {
                id: 27205,
                kind: 'movie' as const,
                title: 'Inception',
                originalTitle: 'Inception',
                overview: '',
                posterUrl: null,
                backdropUrl: null,
                releaseYear: '2010',
                rating: null,
                genres: [],
              },
            ]
          : query === 'Severance'
            ? [
                {
                  id: 95396,
                  kind: 'tv' as const,
                  title: 'Severance',
                  originalTitle: 'Severance',
                  overview: '',
                  posterUrl: null,
                  backdropUrl: null,
                  releaseYear: '2022',
                  rating: null,
                  genres: [],
                },
              ]
            : [],
      ),
      details: vi.fn(async (_source: unknown, kind: string, id: number) => ({
        kind,
        id,
        title: id === 27205 ? 'Inception' : 'Severance',
        releaseYear: id === 27205 ? '2010' : '2022',
        rating: null,
        status: null,
        ids: {},
      })),
      titleFacts: vi.fn(async () => ({ collectionId: null })),
      season: vi.fn(async () => ({ title: 'Season 1', overview: '', posterUrl: null, airDate: null, episodes: [] })),
    }
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      mediaProvider,
      composedMusicSearch: { albums },
      musicSearchBatch: batched(albums),
      musicDetail: { album: musicDetails() },
      musicLibraryRepo: { findAlbum: async () => null },
      composedBooks: { read },
      libraryCatalog: { ...deps.libraryCatalog, knows: vi.fn(async () => false) },
    })
    const scan = await createStorageScan(deps, {
      storageId: 'storage-1',
      requestedByUserId: 'admin-1',
    })
    await processStorageScan(deps, scan.id)

    expect(listFiles).toHaveBeenCalledWith(expect.anything(), { path: 'Airtrove', cursor: null })
    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 6, unidentifiedCount: 1, failedCount: 0 })
    const filed = vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement.collection)
    expect(filed).toEqual(['movies', 'tvshows', 'tvshows', 'music', 'books', 'books'])
    expect(deps.libraryCatalog.fileSubtitle).toHaveBeenCalledTimes(1)
    expect([...scanFiles.rows.values()].map((row) => [row.path, row.collectionType, row.guess.title])).toEqual([
      ['Airtrove/Books/Mystery Notes.pdf', 'books', 'Mystery Notes'],
    ])
  })
  const onePieceResults = [
    {
      id: 111110,
      kind: 'tv' as const,
      title: 'ONE PIECE',
      originalTitle: 'ONE PIECE',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '2023',
      rating: null,
      genres: [],
    },
    {
      id: 37854,
      kind: 'tv' as const,
      title: 'One Piece',
      originalTitle: 'One Piece',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '1999',
      rating: null,
      genres: [],
    },
  ]

  function animeDeps(
    deps: Deps,
    {
      airings,
      scheduleEpisodes = [
        { date: '2024-04-07', seasonNumber: 22, episodeNumber: 1, episodeTitle: null, seasonFinale: false },
        { date: '2024-04-07', seasonNumber: 22, episodeNumber: 2, episodeTitle: null, seasonFinale: false },
      ],
    }: {
      airings: ReturnType<typeof vi.fn>
      scheduleEpisodes?: Array<{
        date: string
        seasonNumber: number
        episodeNumber: number
        episodeTitle: string | null
        seasonFinale: boolean
      }>
    },
  ) {
    const search = vi.fn(async (_source: unknown, title: string) => (title === 'One Piece' ? onePieceResults : []))
    const schedule = vi.fn(async () => ({
      title: 'One Piece',
      posterUrl: null,
      animation: true,
      releases: [],
      externalIds: null,
      episodes: scheduleEpisodes,
    }))
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      mediaProvider: { search, schedule },
      animeEpisodes: { airings, airing: vi.fn() },
      metadataCloud: { ...deps.metadataCloud, providers: async () => ['tmdb', 'anizip'] },
      libraryCatalog: { ...deps.libraryCatalog, knows: vi.fn(async () => true) },
    })
  }

  it('files a scanned anime episode numbered from the start of the series and keeps an unknown number unidentified', async () => {
    const paths = [
      'Airtrove/Anime/[SubsPlease] One Piece - 1100 (1080p).mkv',
      'Airtrove/Anime/[SubsPlease] One Piece - 1101 (1080p).mkv',
    ]
    const { deps, scanFiles } = await depsWith([{ files: paths.map(file), cursor: null }], undefined, 'Airtrove')
    const airings = vi.fn(async (_baseUrl: string, tmdbId: number) =>
      tmdbId === 37854 ? new Map([[1100, { date: '2024-04-07', sameDayBefore: 1 }]]) : null,
    )
    animeDeps(deps, { airings })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)

    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 1, unidentifiedCount: 1, failedCount: 0 })
    const filed = vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement)
    expect(filed).toHaveLength(1)
    expect(filed[0]?.collection).toBe('tvshows')
    expect(filed[0]?.items.map((item) => item.key)).toEqual([
      seriesKey(37854),
      expect.objectContaining({ type: 'Season', seasonNumber: 22 }),
      episodeKey(37854, 22, 2),
    ])
    expect([...scanFiles.rows.values()]).toEqual([
      expect.objectContaining({
        objectKey: paths[1],
        collectionType: 'tvshows',
        status: 'unidentified',
        reason: 'no_match',
        guess: expect.objectContaining({ title: 'One Piece', seasonNumber: null, episodeNumber: 1101 }),
      }),
    ])
  })

  it('records a scanned anime episode as failed when ani.zip cannot be reached', async () => {
    const path = 'Airtrove/Anime/[SubsPlease] One Piece - 1100 (1080p).mkv'
    const { deps, scanFiles } = await depsWith([{ files: [file(path)], cursor: null }], undefined, 'Airtrove')
    const airings = vi.fn(async () => {
      throw new ResourceUpstreamError('ani.zip down')
    })
    animeDeps(deps, { airings })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)

    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 0, unidentifiedCount: 0, failedCount: 1 })
    expect(deps.libraryCatalog.file).not.toHaveBeenCalled()
    expect(scanFiles.rows.get(path)).toMatchObject({
      collectionType: 'tvshows',
      status: 'unidentified',
      reason: 'failed',
      error: 'ani.zip down',
    })
  })

  it('files a scanned anime named by its romaji title and keeps an unknown number unidentified', async () => {
    const paths = [
      'Airtrove/Anime/[SubsPlease] Sousou no Frieren - 07 (1080p).mkv',
      'Airtrove/Anime/[SubsPlease] Sousou no Frieren - 99 (1080p).mkv',
    ]
    const { deps, scanFiles } = await depsWith([{ files: paths.map(file), cursor: null }], undefined, 'Airtrove')
    const frieren = {
      id: 209867,
      kind: 'tv' as const,
      title: '葬送的芙莉莲',
      originalTitle: '葬送のフリーレン',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '2023',
      rating: null,
      genres: ['动画', '动作冒险', '剧情'],
    }
    const search = vi.fn(async (_source: unknown, title: string) => (title === 'Sousou no Frieren' ? [frieren] : []))
    const schedule = vi.fn(async () => ({
      title: 'Frieren',
      posterUrl: null,
      animation: true,
      releases: [],
      externalIds: null,
      episodes: [{ date: '2023-10-20', seasonNumber: 1, episodeNumber: 7, episodeTitle: null, seasonFinale: false }],
    }))
    const series = vi.fn(async (_baseUrl: string, _tmdbId: number) => ({
      titles: ['Sousou no Frieren', '葬送のフリーレン', 'Frieren: Beyond Journey`s End', 'Frieren', '葬送的芙莉莲'],
      airings: new Map([[7, { date: '2023-10-20', sameDayBefore: 0 }]]),
    }))
    const airings = vi.fn()
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      mediaProvider: { search, schedule },
      animeEpisodes: { series, airings, airing: vi.fn() },
      metadataCloud: { ...deps.metadataCloud, providers: async () => ['tmdb', 'anizip'] },
      libraryCatalog: { ...deps.libraryCatalog, knows: vi.fn(async () => true) },
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)

    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 1, unidentifiedCount: 1, failedCount: 0 })
    const filed = vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement)
    expect(filed).toHaveLength(1)
    expect(filed[0]?.collection).toBe('tvshows')
    expect(filed[0]?.items.map((item) => item.key)).toEqual([
      seriesKey(209867),
      expect.objectContaining({ type: 'Season', seasonNumber: 1 }),
      episodeKey(209867, 1, 7),
    ])
    expect([...scanFiles.rows.values()]).toEqual([
      expect.objectContaining({
        objectKey: paths[1],
        collectionType: 'tvshows',
        status: 'unidentified',
        reason: 'no_match',
        guess: expect.objectContaining({ title: 'Sousou no Frieren', seasonNumber: null, episodeNumber: 99 }),
      }),
    ])
    expect(airings).not.toHaveBeenCalled()
  })
})

describe('storage scans named by TMDB romaji titles', () => {
  it('files a scanned anime named by the romaji title and keeps an unmatched name unidentified', async () => {
    const paths = [
      'Airtrove/Anime/[SubsPlease] Kimetsu no Yaiba - 05 (1080p).mkv',
      'Airtrove/Anime/[SubsPlease] Kimetsu no Yaiba Zzz - 05 (1080p).mkv',
    ]
    const { deps, scanFiles } = await depsWith([{ files: paths.map(file), cursor: null }], undefined, 'Airtrove')
    const kimetsu = {
      id: 85937,
      kind: 'tv' as const,
      title: 'Demon Slayer: Kimetsu no Yaiba',
      originalTitle: '鬼滅の刃',
      overview: '',
      posterUrl: null,
      backdropUrl: null,
      releaseYear: '2019',
      rating: null,
      genres: ['Animation'],
    }
    const search = vi.fn(async () => [kimetsu])
    const schedule = vi.fn(async () => ({
      title: 'Demon Slayer',
      posterUrl: null,
      animation: true,
      releases: [],
      externalIds: null,
      episodes: [{ date: '2019-05-04', seasonNumber: 1, episodeNumber: 5, episodeTitle: null, seasonFinale: false }],
    }))
    const series = vi.fn(async (_baseUrl: string, _tmdbId: number) => ({
      titles: ['KnY s1', 'Demon Slayer: Kimetsu no Yaiba', '鬼滅の刃'],
      airings: new Map([[5, { date: '2019-05-04', sameDayBefore: 0 }]]),
    }))
    const romajiTitles = vi.fn(async (_source: unknown, tmdbId: number) =>
      tmdbId === 85937 ? ['Kimetsu no Yaiba'] : [],
    )
    Object.assign(deps, {
      scannedFiles: realScannedFiles,
      mediaKinds: testMediaKinds,
      mediaProvider: { search, schedule, romajiTitles },
      animeEpisodes: { series, airings: vi.fn(), airing: vi.fn() },
      metadataCloud: { ...deps.metadataCloud, providers: async () => ['tmdb', 'anizip'] },
      libraryCatalog: { ...deps.libraryCatalog, knows: vi.fn(async () => true) },
    })
    const scan = await createStorageScan(deps, { storageId: 'storage-1', requestedByUserId: 'admin-1' })
    await processStorageScan(deps, scan.id)

    expect(await getStorageScan(deps, scan.id)).toMatchObject({ addedCount: 1, unidentifiedCount: 1, failedCount: 0 })
    const filed = vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement)
    expect(filed).toHaveLength(1)
    expect(filed[0]?.collection).toBe('tvshows')
    expect(filed[0]?.items.map((item) => item.key)).toEqual([
      seriesKey(85937),
      expect.objectContaining({ type: 'Season', seasonNumber: 1 }),
      episodeKey(85937, 1, 5),
    ])
    expect([...scanFiles.rows.values()]).toEqual([
      expect.objectContaining({
        objectKey: paths[1],
        collectionType: 'tvshows',
        status: 'unidentified',
        reason: 'no_match',
        guess: expect.objectContaining({ title: 'Kimetsu no Yaiba Zzz', seasonNumber: null, episodeNumber: 5 }),
      }),
    ])
    expect(romajiTitles).toHaveBeenCalled()
  })
  it('case 14 refuses a Drive scan saved with the old scope and bare cursor', async () => {
    const { deps, storage, jobsRepo, listFiles, scanFiles } = await depsWith([{ files: [], cursor: null }])
    storage.kind = 'google_drive'
    storage.bucket = 'A'
    storage.prefix = null
    storage.credentialsEncrypted = await encryptConnectorPayload(SECRET, {
      clientId: 'id',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    })
    deps.storageGateways!.google_drive = { listFiles } as unknown as StorageGateway
    const oldRoot = ''
    const settings = JSON.stringify([
      3,
      storage.updatedAt,
      storage.kind,
      storage.endpoint,
      storage.bucket,
      storage.region,
      oldRoot,
      storage.options,
    ])
    const oldScope = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(settings))),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('')
    const scan = await createStorageScan(deps, { storageId: storage.id, requestedByUserId: 'admin-1' })
    const job = jobsRepo.rows.get(scan.id)
    expect(job).toBeTruthy()
    job!.progress = {
      cursor: JSON.stringify({ pages: [], pending: [{ id: 'movies', path: 'Movies' }] }),
      scope: oldScope,
      processedCount: 1,
      skippedCount: 0,
      addedCount: 1,
      updatedCount: 0,
      failedCount: 0,
      unidentifiedCount: 0,
      removedCount: 0,
      lastError: null,
    }
    await processStorageScan(deps, scan.id)
    expect(await getStorageScan(deps, scan.id)).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('settings changed'),
    })
    expect(listFiles).not.toHaveBeenCalled()
    expect(deps.libraryCatalog.file).not.toHaveBeenCalled()
    expect(deps.libraryCatalog.removeFile).not.toHaveBeenCalled()
    expect(scanFiles.rows.size).toBe(0)
  })
})
