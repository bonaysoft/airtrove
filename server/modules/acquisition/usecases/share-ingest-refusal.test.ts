import type { Env } from '@server/env'
import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import { DriveError } from '@server/modules/storage/gateways/drives/client'
import { memoryReleaseRefusals } from '@server/test-support/memory-release-refusals'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { filmWork } from './kinds/video-archive'
import { getIngestAttempt, IngestAttemptFailedError, ingestChosenShare } from './share-ingest'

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
  downloadUrl: 'https://cloud.189.cn/t/abc',
  magnetUrl: null,
  infoUrl: null,
  infoHash: null,
  categories: [],
  categoryIds: [],
  indexerFlags: [],
  imdbId: null,
  tmdbId: 123,
  tvdbId: null,
  provider: 'tianyi',
  passcode: 'abcd',
} as IndexerSearchItem

const FILE: ShareFile = { id: 'file-1', path: 'Film.2023.1080p.WEB-DL.H.264.mkv', sizeBytes: 4 * 1024 ** 3 }

const TARGET: StorageRecord = {
  id: 'target-1',
  name: 'Tianyi',
  kind: 'tianyi',
  endpoint: 'https://cloud.189.cn',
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

const CONFIG = { kind: 'tianyi', prefix: null, options: { forcePathStyle: true } } as unknown as StorageConfig
const ENV = { connectorCredentialsSecret: 'secret' } as Env
const DEFAULT_MESSAGE = 'The chosen release could not be brought into the library.'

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

function makeDeps(repo: ShareTransfersRepo, transferShare: () => Promise<void>) {
  const gateway = {
    listShareFiles: vi.fn(async () => [FILE]),
    transferShare,
    shareDigests: ['md5'],
    probe: async () => undefined,
    createMultipartUpload: async () => ({ providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }),
    presignUploadPart: async () => ({ url: '', headers: {} }),
    completeMultipartUpload: async () => ({ etag: null }),
    abortMultipartUpload: async () => undefined,
    listFiles: async () => ({ files: [], cursor: null }),
    locateUpload: async () => null,
  }
  return {
    shareTransfersRepo: repo,
    releaseRefusalsRepo: memoryReleaseRefusals(),
    storagesRepo: {
      getEnabled: async (id: string) => (id === TARGET.id ? TARGET : null),
      get: async (id: string) => (id === TARGET.id ? TARGET : null),
      listEnabled: async () => [TARGET],
    },
    storageGateways: { tianyi: gateway },
    mediaKinds: { acquisition: kinds },
    events: { publish: vi.fn(async (_event: { payload: ArchivedFile }) => undefined) },
  } as unknown as Deps
}

const input = {
  release: RELEASE,
  storageId: TARGET.id,
  mediaKey: 'tmdb:movie:123',
  requestId: null,
}

describe('a failed share transfer read back as an attempt [spec: requests/transfer-failure-named]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: TARGET, config: CONFIG })
  })

  it('carries the drive’s own answer in the attempt and in the refusal', async () => {
    const memory = memoryRepo()
    const deps = makeDeps(memory.repo, async () => {
      throw new DriveError('rejected', undefined, { cause: new Error('123pan answered code 5999: X') })
    })

    const thrown = await ingestChosenShare(deps, ENV, input).then(
      () => null,
      (error: unknown) => error,
    )

    const record = memory.records()[0]
    expect(record?.error).toBe('transfer-failed')
    expect(record?.errorDetail).toContain('123pan answered code 5999: X')
    expect(thrown).toBeInstanceOf(IngestAttemptFailedError)
    const failed = thrown as IngestAttemptFailedError
    expect(failed.reason).toBe('transfer-failed')
    expect(failed.message).toBe(record?.errorDetail)

    const attempt = await getIngestAttempt(deps, record?.id ?? '')
    expect(attempt).toMatchObject({
      status: 'failed',
      reason: 'transfer-failed',
      detail: record?.errorDetail,
    })
  })

  it('shows no detail and keeps the default message when the drive gave none', async () => {
    const memory = memoryRepo()
    const deps = makeDeps(memory.repo, async () => {
      throw new Error()
    })

    const thrown = await ingestChosenShare(deps, ENV, input).then(
      () => null,
      (error: unknown) => error,
    )

    const record = memory.records()[0]
    expect(record?.error).toBe('transfer-failed')
    expect(record?.errorDetail).toBeNull()
    expect(thrown).toBeInstanceOf(IngestAttemptFailedError)
    const failed = thrown as IngestAttemptFailedError
    expect(failed.reason).toBe('transfer-failed')
    expect(failed.message).toBe(DEFAULT_MESSAGE)

    const attempt = await getIngestAttempt(deps, record?.id ?? '')
    expect(attempt).toMatchObject({ status: 'failed', reason: 'transfer-failed', detail: null })
  })
})
