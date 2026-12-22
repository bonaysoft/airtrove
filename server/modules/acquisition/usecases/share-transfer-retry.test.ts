import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { CopyProgress, ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import { DriveError } from '@server/modules/storage/gateways/drives/client'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import { planArchive } from './archive'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { episodesWork, filmWork } from './kinds/video-archive'
import { ShareTransferError, transferShareRelease } from './share-transfer'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn() }
})

import { resolveStorageConfig } from '@server/modules/storage'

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

const WORK = filmWork({
  tmdbId: 123,
  releaseTitle: RELEASE.title,
  title: 'Film',
  year: 2023,
  titles: ['Film'],
})
const TARGET_KEY = planArchive([{ path: FILE.path, sizeBytes: FILE.sizeBytes, fileIdx: 0 }], WORK).placements[0]?.path

function memoryRepo(seed: ShareTransferRecord[] = []): {
  repo: ShareTransfersRepo
  records(): ShareTransferRecord[]
} {
  const rows = new Map<string, ShareTransferRecord>(seed.map((record) => [record.id, { ...record }]))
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
  listShareFiles?: ReturnType<typeof vi.fn>
  published?: ArchivedFile[]
  kinds?: AcquisitionKind[]
}) {
  const published = input.published ?? []
  const gateway = {
    listShareFiles: input.listShareFiles ?? vi.fn(async () => [FILE]),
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
    mediaKinds: { acquisition: input.kinds ?? kinds },
    events: {
      publish: vi.fn(async (event: { payload: ArchivedFile }) => {
        published.push(event.payload)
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

function stuckRecord(progress: CopyProgress, status: ShareTransferRecord['status'], updatedAt: number) {
  return {
    id: 'transfer-1',
    requestId: 'request-1',
    indexerId: null,
    storageId: 'storage-1',
    mediaKey: 'tmdb:movie:123',
    category: null,
    releaseId: RELEASE.id,
    releaseTitle: RELEASE.title,
    shareUrl: 'https://pan.quark.cn/s/abc',
    passcode: 'abcd',
    status,
    error: status === 'failed' ? ('transfer-failed' as const) : null,
    progress: { [TARGET_KEY as string]: progress },
    filedAt: null,
    createdAt: updatedAt - 10,
    updatedAt,
  } satisfies ShareTransferRecord
}

describe('a share transfer retried after a refused save [spec: cloud-drives/refused-save-asked-again]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  afterEach(() => vi.restoreAllMocks())

  it('stamps each saving checkpoint and retries a refused save until it completes and files once', async () => {
    const T = 1_700_000_000_000
    const now = vi.spyOn(Date, 'now').mockReturnValue(T)
    const memory = memoryRepo()
    const published: ArchivedFile[] = []
    const transfer = vi.fn(
      async (
        _config: StorageConfig,
        call: { previous?: CopyProgress; checkpoint: (next: CopyProgress) => Promise<void> },
      ) => {
        if (!call.previous) {
          await call.checkpoint({ phase: 'saving' })
          expect(memory.records()[0]?.progress[TARGET_KEY as string]).toEqual({ phase: 'saving', at: T })
          await call.checkpoint({ phase: 'saving', refused: true })
          expect(memory.records()[0]?.progress[TARGET_KEY as string]).toEqual({
            phase: 'saving',
            refused: true,
            at: T,
          })
          throw new DriveError('rejected', 'out of space')
        }
        await call.checkpoint({ phase: 'saving' })
        await call.checkpoint({ phase: 'saved', id: 'copy-1' })
        expect(memory.records()[0]?.progress[TARGET_KEY as string]).toEqual({ phase: 'saved', id: 'copy-1' })
        await call.checkpoint({ phase: 'verified', id: 'copy-1' })
        expect(memory.records()[0]?.progress[TARGET_KEY as string]).toEqual({ phase: 'verified', id: 'copy-1' })
      },
    )
    const deps = makeDeps({ repo: memory.repo, transfer, published })

    await expect(transferShareRelease(deps, 'secret', input)).rejects.toBeInstanceOf(ShareTransferError)
    expect(memory.records()[0]).toMatchObject({
      status: 'failed',
      progress: { [TARGET_KEY as string]: { phase: 'saving', refused: true, at: T } },
    })

    await transferShareRelease(deps, 'secret', input)

    expect(transfer.mock.calls[1]?.[1]).toMatchObject({
      previous: { phase: 'saving', refused: true, at: T },
    })
    expect(memory.records()[0]).toMatchObject({ status: 'completed' })
    expect(published).toHaveLength(1)
    expect(now).toHaveBeenCalled()
  })

  it('copies only the refused episode again and passes its refusal on retry', async () => {
    const memory = memoryRepo()
    const published: ArchivedFile[] = []
    const copied: string[] = []
    let failing = true
    const transfer = vi.fn(
      async (
        _config: StorageConfig,
        call: { source: ShareFile; checkpoint: (next: CopyProgress) => Promise<void> },
      ) => {
        copied.push(call.source.id)
        if (call.source.id === 's1e3' && failing) {
          failing = false
          await call.checkpoint({ phase: 'saving' })
          await call.checkpoint({ phase: 'saving', refused: true })
          throw new DriveError('rejected', 'out of space')
        }
        await call.checkpoint({ phase: 'verified', id: `copy-${call.source.id}` })
      },
    )
    const seasonKind: AcquisitionKind = {
      id: 'video',
      async archiveSubject(_deps, subject) {
        return episodesWork(
          { tmdbId: 77, releaseTitle: subject.spec.title ?? null, title: 'Show', year: 2026 },
          subject.spec.episodes,
        )
      },
      async searchPlan() {
        throw new Error('not used')
      },
    }
    const episodes = [
      { id: 's1e2', path: 'Show/Show.S01E02.1080p.mkv', sizeBytes: 1024 },
      { id: 's1e3', path: 'Show/Show.S01E03.1080p.mkv', sizeBytes: 1024 },
      { id: 's1e4', path: 'Show/Show.S01E04.1080p.mkv', sizeBytes: 1024 },
    ]
    const deps = makeDeps({
      repo: memory.repo,
      transfer,
      listShareFiles: vi.fn(async () => episodes),
      published,
      kinds: [seasonKind],
    })
    const seasonInput = {
      ...input,
      mediaKey: 'tmdb:tv:77',
      episodes: { seasonNumber: 1, episodeNumbers: [2, 3, 4] },
    }

    const first = await transferShareRelease(deps, 'secret', seasonInput)
    expect(first.episodeNumbers).toEqual([2, 4])
    expect(memory.records()[0]).toMatchObject({ status: 'failed' })

    copied.length = 0
    published.length = 0
    const retry = await transferShareRelease(deps, 'secret', seasonInput)
    expect(retry.episodeNumbers).toEqual([2, 3, 4])
    expect(copied).toEqual(['s1e3'])
    const retryCall = transfer.mock.calls.at(-1)?.[1] as { previous?: CopyProgress } | undefined
    expect(retryCall?.previous).toMatchObject({ phase: 'saving', refused: true })
    expect(memory.records()[0]).toMatchObject({ status: 'completed' })
  })
})

describe('a share transfer retried after an unanswered save [spec: cloud-drives/unanswered-save-not-repeated]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  afterEach(() => vi.restoreAllMocks())

  it('passes the stored update time as the save time for a failed row stuck saving', async () => {
    const T = 1_700_000_000_000
    const memory = memoryRepo([stuckRecord({ phase: 'saving' }, 'failed', T)])
    const transfer = vi.fn(
      async (
        _config: StorageConfig,
        call: { previous?: CopyProgress; checkpoint: (next: CopyProgress) => Promise<void> },
      ) => {
        await call.checkpoint({ phase: 'verified', id: 'copy-1' })
      },
    )
    const deps = makeDeps({ repo: memory.repo, transfer })

    await transferShareRelease(deps, 'secret', input)

    expect(transfer.mock.calls[0]?.[1]).toMatchObject({ previous: { phase: 'saving', at: T } })
  })

  it.each([
    ['a corrupt save time', { phase: 'saving', at: 'corrupt' }, { phase: 'saving', at: 1_700_000_000_000 }],
    ['a saved entry', { phase: 'saved', id: 'copy-1' }, { phase: 'saved', id: 'copy-1' }],
    ['a verified entry', { phase: 'verified', id: 'copy-1' }, { phase: 'verified', id: 'copy-1' }],
  ] as const)('normalizes %s before handing it to the gateway', async (_name, stored, expected) => {
    const T = 1_700_000_000_000
    const memory = memoryRepo([stuckRecord(stored as CopyProgress, 'failed', T)])
    const transfer = vi.fn(async (_config: StorageConfig, _call: unknown) => undefined)
    const deps = makeDeps({ repo: memory.repo, transfer })

    await transferShareRelease(deps, 'secret', input)

    expect(transfer.mock.calls[0]?.[1]).toMatchObject({ previous: expected })
  })

  it('passes the stored update time for a row the Worker left transferring mid-save', async () => {
    const T = 1_700_000_000_000
    const memory = memoryRepo([stuckRecord({ phase: 'saving' }, 'transferring', T)])
    const transfer = vi.fn(async (_config: StorageConfig, _call: unknown) => undefined)
    const deps = makeDeps({ repo: memory.repo, transfer })

    await transferShareRelease(deps, 'secret', input)

    expect(transfer.mock.calls[0]?.[1]).toMatchObject({ previous: { phase: 'saving', at: T } })
  })
})
