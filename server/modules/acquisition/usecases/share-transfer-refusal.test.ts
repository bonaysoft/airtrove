import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { CopyProgress, ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import { DriveError } from '@server/modules/storage/gateways/drives/client'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { filmWork } from './kinds/video-archive'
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
} as IndexerSearchItem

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

type FailCall = { id: string; error: string; detail: string | null | undefined }

function memoryRepo(): {
  repo: ShareTransfersRepo
  records(): ShareTransferRecord[]
  fails: FailCall[]
} {
  const rows = new Map<string, ShareTransferRecord>()
  const fails: FailCall[] = []
  return {
    records: () => [...rows.values()],
    fails,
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
        const updated = {
          ...record,
          status: 'transferring' as const,
          error: null,
          errorDetail: null,
          updatedAt: expectedUpdatedAt + 1,
        }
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
          errorDetail: null,
          filedAt,
          updatedAt: expectedUpdatedAt + 1,
        }
        rows.set(id, updated)
        return updated
      },
      async fail(id, error, expectedUpdatedAt, detail) {
        fails.push({ id, error, detail })
        const record = rows.get(id)
        if (!record || record.updatedAt !== expectedUpdatedAt) return null
        const updated = {
          ...record,
          status: 'failed' as const,
          error,
          errorDetail: detail ?? null,
          updatedAt: expectedUpdatedAt + 1,
        }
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

function makeDeps(input: { repo: ShareTransfersRepo; transfer: ReturnType<typeof vi.fn>; published: ArchivedFile[] }) {
  const gateway = {
    listShareFiles: vi.fn(async () => [FILE]),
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

describe('a share transfer the drive refused [spec: requests/transfer-failure-named]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  it('records and logs the drive’s own answer while still failing the transfer', async () => {
    const memory = memoryRepo()
    const transfer = vi.fn(
      async (
        _config: StorageConfig,
        _input: { source: ShareFile; checkpoint: (next: CopyProgress) => Promise<void> },
      ): Promise<void> => {
        throw new DriveError('rejected', undefined, { cause: new Error('123pan answered code 5999: X') })
      },
    )
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, transfer, published })
    const warned: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '))
    })

    const thrown = await transferShareRelease(deps, 'secret', input).then(
      () => null,
      (error: unknown) => error,
    )

    expect(thrown).toBeInstanceOf(ShareTransferError)
    expect((thrown as Error).message).toBe('The share transfer failed.')
    expect(memory.fails).toHaveLength(1)
    expect(memory.fails[0]).toMatchObject({ error: 'transfer-failed' })
    expect(memory.fails[0]?.detail).toContain('123pan answered code 5999: X')
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'transfer-failed' })
    expect(memory.records()[0]?.errorDetail).toContain('123pan answered code 5999: X')
    expect(published).toHaveLength(0)

    const logged = warned.filter((line) => line.includes('share_transfer.failed'))
    expect(logged).toHaveLength(1)
    const line = JSON.parse(logged[0] ?? '{}') as Record<string, unknown>
    expect(line).toMatchObject({ event: 'share_transfer.failed', reason: 'transfer-failed' })
    expect(String(line.detail)).toContain('123pan answered code 5999: X')
    expect(logged[0]).not.toContain(RELEASE.downloadUrl ?? '')
    expect(logged[0]).not.toContain(RELEASE.passcode ?? '')
    warn.mockRestore()
  })
})
