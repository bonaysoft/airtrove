import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { CopyProgress, ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import { memoryReleaseRefusals } from '@server/test-support/memory-release-refusals'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { filmWork } from './kinds/video-archive'
import { ShareTransferError, transferShareRelease } from './share-transfer'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn(), storedFileAccess: vi.fn(), readVideoLengthMs: vi.fn() }
})

import { readVideoLengthMs, resolveStorageConfig, storedFileAccess } from '@server/modules/storage'

vi.mock('./archive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./archive')>()
  return { ...actual, planArchive: vi.fn(actual.planArchive) }
})

import { planArchive } from './archive'

const RELEASE: IndexerSearchItem = {
  id: 'airindex-share-1',
  downloadTarget: null,
  title: 'Film.2023.1080p.WEB-DL.H.264',
  fileName: null,
  indexer: 'AirIndex',
  size: 4 * 1024 ** 3,
  seeders: 0,
  leechers: null,
  files: 1,
  protocol: 'cloudshare',
  publishDate: null,
  downloadUrl: 'https://pan.quark.cn/s/abc',
  magnetUrl: null,
  infoUrl: null,
  infoHash: null,
  categories: [],
  categoryIds: [],
  indexerFlags: [],
  imdbId: null,
  tmdbId: 123,
  tvdbId: null,
  provider: 'quark',
  passcode: 'abcd',
}

const FILE: ShareFile = { id: 'file-1', path: 'Film.2023.1080p.WEB-DL.H.264.mkv', sizeBytes: 4 * 1024 ** 3 }

const STORAGE: StorageRecord = {
  id: 'storage-1',
  name: 'Quark',
  kind: 'quark',
  endpoint: 'https://pan.quark.cn',
  bucket: 'media',
  region: 'auto',
  prefix: null,
  capacityBytes: null,
  credentialsEncrypted: 'sealed',
  options: { forcePathStyle: true },
  isDefault: true,
  isEnabled: true,
  healthStatus: 'online',
  healthMessage: null,
  healthCheckedAt: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
}

const CONFIG = {
  kind: 'quark',
  endpoint: 'https://pan.quark.cn',
  bucket: 'media',
  region: 'auto',
  prefix: null,
  credentials: {},
  options: { forcePathStyle: true },
} as unknown as StorageConfig

function memoryRepo(): { repo: ShareTransfersRepo; records(): ShareTransferRecord[] } {
  const rows = new Map<string, ShareTransferRecord>()
  return {
    records: () => [...rows.values()],
    repo: {
      async create(record) {
        if (rows.has(record.id)) return false
        rows.set(record.id, { ...record })
        return true
      },
      async findById(id) {
        return rows.get(id) ?? null
      },
      async listForRequest(requestId) {
        return [...rows.values()].filter((record) => record.requestId === requestId)
      },
      async findForRelease(requestId, releaseId, storageId) {
        return (
          [...rows.values()].find(
            (record) =>
              record.requestId === requestId && record.releaseId === releaseId && record.storageId === storageId,
          ) ?? null
        )
      },
      async resume(id, expectedUpdatedAt) {
        const record = rows.get(id)
        if (!record || record.updatedAt !== expectedUpdatedAt) return null
        const updated = { ...record, status: 'transferring' as const, error: null, updatedAt: expectedUpdatedAt + 1 }
        rows.set(id, updated)
        return updated
      },
      async saveProgress(id, progress, expectedUpdatedAt) {
        const record = rows.get(id)
        if (!record || record.updatedAt !== expectedUpdatedAt) return null
        const updated = { ...record, progress: { ...progress }, updatedAt: expectedUpdatedAt + 1 }
        rows.set(id, updated)
        return updated
      },
      async complete(id, filedAt, expectedUpdatedAt) {
        const record = rows.get(id)
        if (!record || record.updatedAt !== expectedUpdatedAt) return null
        const updated = {
          ...record,
          status: 'completed' as const,
          error: null,
          filedAt,
          updatedAt: expectedUpdatedAt + 1,
        }
        rows.set(id, updated)
        return updated
      },
      async fail(id, error, expectedUpdatedAt) {
        const record = rows.get(id)
        if (!record || record.updatedAt !== expectedUpdatedAt) return null
        const updated = { ...record, status: 'failed' as const, error, updatedAt: expectedUpdatedAt + 1 }
        rows.set(id, updated)
        return updated
      },
    },
  }
}

const kinds: AcquisitionKind[] = [
  {
    id: 'video',
    async archiveSubject(_deps, subject) {
      return filmWork({
        tmdbId: 123,
        releaseTitle: subject.spec.title ?? null,
        title: 'Film',
        year: 2023,
        titles: ['Film'],
      })
    },
    async searchPlan() {
      throw new Error('not used')
    },
  },
]

function makeDeps(input: {
  repo: ShareTransfersRepo
  transfer: ReturnType<typeof vi.fn>
  listShareFiles: ReturnType<typeof vi.fn>
  published: ArchivedFile[]
}) {
  const gateway = {
    listShareFiles: input.listShareFiles,
    transferShare: input.transfer,
    probe: async () => undefined,
    createMultipartUpload: async () => ({ providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }),
    presignUploadPart: async () => ({ url: '', headers: {} }),
    completeMultipartUpload: async () => ({ etag: null }),
    abortMultipartUpload: async () => undefined,
    listFiles: async () => ({ files: [], cursor: null }),
    locateUpload: async () => null,
  }
  return {
    shareTransfersRepo: input.repo,
    storageGateways: { quark: gateway },
    mediaKinds: { acquisition: kinds },
    events: {
      publish: vi.fn(async (event: { payload: ArchivedFile }) => {
        input.published.push(event.payload)
      }),
    },
  } as unknown as Deps
}

const input = {
  requestId: 'request-1',
  indexerId: null,
  mediaKey: 'tmdb:movie:123',
  release: RELEASE,
  targetStorageId: 'storage-1',
}

describe('transferShareRelease [spec: requests/share-transfer-resumes]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  it('records a failed share that no longer lists a file it planned', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer: vi.fn(), listShareFiles, published })
    const planned = vi.mocked(planArchive)
    const original = planned.getMockImplementation()
    planned.mockImplementationOnce((files, work, directories) => {
      const plan = original?.(files, work, directories) ?? { placements: [], leftOut: [] }
      return { ...plan, placements: plan.placements.map((placement) => ({ ...placement, sourcePath: 'gone.mkv' })) }
    })

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow(
      'The share no longer lists a file it was to transfer.',
    )
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'file-missing' })
  })

  it('transfers the share into the storage and files it once', async () => {
    const memory = memoryRepo()
    const transfer = vi.fn(
      async (
        _config: StorageConfig,
        input: { source: ShareFile; checkpoint: (next: CopyProgress) => Promise<void> },
      ) => {
        await input.checkpoint({ phase: 'saving' })
        await input.checkpoint({ phase: 'saved', id: 'copy-1' })
        await input.checkpoint({ phase: 'verified', id: 'copy-1' })
      },
    )
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer, listShareFiles, published })

    const first = await transferShareRelease(deps, 'secret', input)
    expect(transfer).toHaveBeenCalledTimes(1)
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({
      downloadId: first.transferId,
      mediaKey: 'tmdb:movie:123',
      storageId: 'storage-1',
    })

    // [spec: requests/share-transfer-resumes]
    const publishedBefore = published.length
    const second = await transferShareRelease(deps, 'secret', input)
    expect(second.transferId).toBe(first.transferId)
    expect(transfer).toHaveBeenCalledTimes(1)
    expect(published).toHaveLength(publishedBefore)
  })

  it('resumes an interrupted transfer and files once', async () => {
    const memory = memoryRepo()
    // [spec: requests/share-transfer-resumes]
    const transfer = vi.fn(
      async (
        _config: StorageConfig,
        input: { previous?: CopyProgress; checkpoint: (next: CopyProgress) => Promise<void> },
      ) => {
        if (input.previous?.phase === 'verified') return
        await input.checkpoint({ phase: 'saving' })
        await input.checkpoint({ phase: 'saved', id: 'copy-1' })
        if (!input.previous) throw new ShareTransferError('interrupted')
        await input.checkpoint({ phase: 'verified', id: 'copy-1' })
      },
    )
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer, listShareFiles, published })

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('interrupted')
    expect(published).toHaveLength(0)

    const retried = await transferShareRelease(deps, 'secret', input)
    expect(retried.transferId).toBe(memory.records()[0]?.id)
    expect(transfer).toHaveBeenCalledTimes(2)
    // [spec: requests/share-transfer-resumes]
    expect(transfer.mock.calls[1]?.[1]).toMatchObject({ previous: { phase: 'saved', id: 'copy-1' } })
    expect(published).toHaveLength(1)
  })

  it('refuses a share whose files do not match the film', async () => {
    const memory = memoryRepo()
    const transfer = vi.fn()
    const listShareFiles = vi.fn(async () => [{ id: 'nfo', path: 'Film.2023.1080p.nfo', sizeBytes: 10 }])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer, listShareFiles, published })

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('No files in this share match')
    expect(transfer).not.toHaveBeenCalled()
  })

  it('refuses when the storage cannot transfer shares', async () => {
    const memory = memoryRepo()
    const gateway = {
      probe: async () => undefined,
      createMultipartUpload: async () => ({ providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }),
      presignUploadPart: async () => ({ url: '', headers: {} }),
      completeMultipartUpload: async () => ({ etag: null }),
      abortMultipartUpload: async () => undefined,
      listFiles: async () => ({ files: [], cursor: null }),
      locateUpload: async () => null,
    }
    const deps = { shareTransfersRepo: memory.repo, storageGateways: { quark: gateway } } as unknown as Deps

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('cannot transfer shares')
  })

  it('records a failed share whose files cannot be listed', async () => {
    const memory = memoryRepo()
    const transfer = vi.fn()
    const listShareFiles = vi.fn(async () => {
      throw new Error('share gone')
    })
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer, listShareFiles, published })

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('The share could not be read.')
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'share-unreadable' })
    expect(transfer).not.toHaveBeenCalled()
  })

  it('records a failed share whose copy throws', async () => {
    const memory = memoryRepo()
    const transfer = vi.fn(async () => {
      throw new Error('drive refused')
    })
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer, listShareFiles, published })

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('The share transfer failed.')
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'transfer-failed' })
    expect(published).toHaveLength(0)
  })
})

describe('transferShareRelease share URL normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  function shareDeps() {
    const memory = memoryRepo()
    const transfer = vi.fn(async (_config: StorageConfig, _input: unknown) => undefined)
    const listShareFiles = vi.fn(async () => [FILE])
    const deps = makeDeps({ repo: memory.repo, transfer, listShareFiles, published: [] })
    return { memory, transfer, listShareFiles, deps }
  }

  it('refuses a non-share release and a share without a download URL', async () => {
    for (const release of [
      { ...RELEASE, protocol: 'torrent' },
      { ...RELEASE, downloadUrl: null },
    ]) {
      const { memory, deps } = shareDeps()
      await expect(transferShareRelease(deps, 'secret', { ...input, release })).rejects.toThrow(
        'The release is not a share.',
      )
      expect(memory.records()).toHaveLength(0)
    }
  })

  it('strips an embedded URL passcode before recording and opening the share', async () => {
    const { memory, transfer, listShareFiles, deps } = shareDeps()
    const release = { ...RELEASE, downloadUrl: 'https://pan.quark.cn/s/abc?pwd=wxyz' }
    delete release.passcode

    await transferShareRelease(deps, 'secret', { ...input, release })
    expect(listShareFiles).toHaveBeenCalledWith(CONFIG, {
      url: 'https://pan.quark.cn/s/abc',
      passcode: 'wxyz',
    })
    expect(transfer).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ url: 'https://pan.quark.cn/s/abc', passcode: 'wxyz' }),
    )
    expect(memory.records()[0]).toMatchObject({
      shareUrl: 'https://pan.quark.cn/s/abc',
      passcode: 'wxyz',
    })
  })

  it('falls back to the URL passcode when the explicit one is blank and trims a padded one', async () => {
    const blank = shareDeps()
    const blankRelease = {
      ...RELEASE,
      downloadUrl: 'https://pan.quark.cn/s/abc?pwd=wxyz',
      passcode: '   ',
    }
    await transferShareRelease(blank.deps, 'secret', { ...input, release: blankRelease })
    expect(blank.listShareFiles).toHaveBeenCalledWith(CONFIG, {
      url: 'https://pan.quark.cn/s/abc',
      passcode: 'wxyz',
    })
    expect(blank.memory.records()[0]).toMatchObject({ shareUrl: 'https://pan.quark.cn/s/abc', passcode: 'wxyz' })

    const padded = shareDeps()
    const paddedRelease = {
      ...RELEASE,
      downloadUrl: 'https://pan.quark.cn/s/abc?pwd=wxyz',
      passcode: ' 9999 ',
    }
    await transferShareRelease(padded.deps, 'secret', { ...input, release: paddedRelease })
    expect(padded.listShareFiles).toHaveBeenCalledWith(CONFIG, {
      url: 'https://pan.quark.cn/s/abc',
      passcode: '9999',
    })
    expect(padded.memory.records()[0]).toMatchObject({ shareUrl: 'https://pan.quark.cn/s/abc', passcode: '9999' })
  })

  it('leaves a clean URL without a passcode untouched', async () => {
    const { memory, transfer, listShareFiles, deps } = shareDeps()
    const release = { ...RELEASE, downloadUrl: 'https://pan.quark.cn/s/abc' }
    delete release.passcode

    await transferShareRelease(deps, 'secret', { ...input, release })
    expect(listShareFiles).toHaveBeenCalledWith(CONFIG, { url: 'https://pan.quark.cn/s/abc' })
    expect(transfer.mock.calls[0]?.[1]).not.toHaveProperty('passcode')
    expect(memory.records()[0]).toMatchObject({ shareUrl: 'https://pan.quark.cn/s/abc', passcode: null })
  })
})

describe('a film saved from a share [spec: downloads/tasks/archive/fake-film-saved-by-drive]', () => {
  const saveVerified = async (
    _config: StorageConfig,
    { checkpoint }: { checkpoint: (next: CopyProgress) => Promise<void> },
  ) => checkpoint({ phase: 'verified', id: 'copy-1' })

  function shareOf(minutes: number, canRemove = true) {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
    vi.mocked(storedFileAccess).mockResolvedValue({ kind: 'redirect', location: 'https://drive.test/film' })
    vi.mocked(readVideoLengthMs).mockResolvedValue(minutes * 60_000)
    const memory = memoryRepo()
    const published: ArchivedFile[] = []
    const listShareFiles = vi.fn(async () => [FILE])
    const deps = makeDeps({ repo: memory.repo, transfer: vi.fn(saveVerified), listShareFiles, published })
    const refusals = memoryReleaseRefusals()
    const film = { tmdbId: 123, title: 'Film', year: 2023, titles: ['Film'], runtimeMinutes: 150 }
    Object.assign(deps, {
      releaseRefusalsRepo: refusals,
      mediaKinds: { acquisition: [{ id: 'video', archiveSubject: async () => filmWork(film) }] },
    })
    if (canRemove) Object.assign(deps.storageGateways?.quark as object, { removeFile: vi.fn() })
    return { deps, memory, published, refusals }
  }

  it('is removed, not filed and remembered when it runs far shorter than the film', async () => {
    const { deps, memory, published, refusals } = shareOf(24)
    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('runs 24 minutes, but the film runs 150')
    expect(published).toEqual([
      { storageId: 'storage-1', objectKey: expect.stringContaining('Film'), fileId: 'copy-1' },
    ])
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'far-shorter-than-film', progress: {} })
    expect(refusals.rows).toEqual([
      {
        releaseKey: 'https://pan.quark.cn/s/abc',
        mediaKey: 'tmdb:movie:123',
        requestId: null,
        reason: 'far-shorter-than-film',
        fake: { fileMinutes: 24, filmMinutes: 150 },
        expiresAt: null,
      },
    ])
  })

  it('is still not filed on a drive that cannot remove files', async () => {
    const { deps, memory, published } = shareOf(24, false)
    await expect(transferShareRelease(deps, 'secret', input)).rejects.toThrow('probably a fake')
    expect(published).toEqual([])
    expect(memory.records()[0]).toMatchObject({ status: 'failed' })
  })

  it('is filed when it runs as long as the film', async () => {
    const { deps, published, refusals } = shareOf(149)
    await transferShareRelease(deps, 'secret', input)
    expect(published).toEqual([expect.objectContaining({ mediaKey: 'tmdb:movie:123' })])
    expect(refusals.rows).toEqual([])
  })
})
