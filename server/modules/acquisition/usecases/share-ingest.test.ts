import type { Env } from '@server/env'
import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import { memoryReleaseRefusals } from '@server/test-support/memory-release-refusals'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { filmWork } from './kinds/video-archive'
import { copyShareByDigests } from './share-digest-copy'
import { getIngestAttempt, IngestMethodUnavailableError, ingestShare } from './share-ingest'
import { ShareTransferPartialError } from './share-transfer'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return {
    ...actual,
    resolveStorageConfig: vi.fn(),
    instantTransferFromDigest: vi.fn(),
    storedFileAccess: vi.fn(),
    readVideoLengthMs: vi.fn(),
  }
})

import {
  instantTransferFromDigest,
  readVideoLengthMs,
  resolveStorageConfig,
  storedFileAccess,
} from '@server/modules/storage'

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
}

const FILE: ShareFile = {
  id: 'file-1',
  path: 'Film.2023.1080p.WEB-DL.H.264.mkv',
  sizeBytes: 4 * 1024 ** 3,
  digests: [{ algorithm: 'md5', value: 'd41d8cd98f00b204e9800998ecf8427e' }],
}

const FILE_CD1: ShareFile = {
  id: 'file-cd1',
  path: 'Film.2023.CD1.mkv',
  sizeBytes: 2 * 1024 ** 3,
  digests: [{ algorithm: 'md5', value: '11111111111111111111111111111111' }],
}

const FILE_CD2: ShareFile = {
  id: 'file-cd2',
  path: 'Film.2023.CD2.mkv',
  sizeBytes: 2 * 1024 ** 3,
  digests: [{ algorithm: 'md5', value: '22222222222222222222222222222222' }],
}

const PART_PATH = 'Movies/Film (2023) [tmdbid-123]/Film (2023) - pt1.mkv'

const TARGET: StorageRecord = {
  id: 'target-1',
  name: '123 Pan',
  kind: '123pan',
  endpoint: 'https://www.123pan.com',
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

const SOURCE: StorageRecord = { ...TARGET, id: 'source-1', name: 'Tianyi', kind: 'tianyi', isDefault: false }

const TARGET_CONFIG = { kind: '123pan', prefix: null, options: { forcePathStyle: true } } as unknown as StorageConfig
const SOURCE_CONFIG = { kind: 'tianyi', prefix: null, options: { forcePathStyle: true } } as unknown as StorageConfig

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
  listShareFiles: ReturnType<typeof vi.fn>
  published: ArchivedFile[]
  source?: Record<string, unknown>
}) {
  return {
    shareTransfersRepo: input.repo,
    storagesRepo: {
      listEnabled: async () => [TARGET, SOURCE],
      get: async (id: string) => [TARGET, SOURCE].find((storage) => storage.id === id) ?? null,
    },
    storageGateways: {
      '123pan': { digests: { algorithms: ['md5'] }, probe: async () => undefined },
      tianyi: {
        listShareFiles: input.listShareFiles,
        shareDigests: ['md5'],
        probe: async () => undefined,
        ...input.source,
      },
    },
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
  targetStorageId: 'target-1',
  sourceStorageId: 'source-1',
}

const ENV = { connectorCredentialsSecret: 'secret' } as Env

function instantTransferShare(deps: Deps, _secret: string, value: typeof input) {
  return ingestShare(deps, ENV, {
    release: value.release,
    storage: TARGET,
    mediaKey: value.mediaKey,
    requestId: value.requestId,
    indexerId: value.indexerId,
  })
}

describe("ingestShare copying another drive's share by digest [spec: requests/cross-disk-instant]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, storageId) =>
      storageId === 'target-1' ? { record: TARGET, config: TARGET_CONFIG } : { record: SOURCE, config: SOURCE_CONFIG },
    )
  })

  it('records a failed share that no longer lists a file it planned', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    const planned = vi.mocked(planArchive)
    const original = planned.getMockImplementation()
    planned.mockImplementationOnce((files, work, directories) => {
      const plan = original?.(files, work, directories) ?? { placements: [], leftOut: [] }
      return { ...plan, placements: plan.placements.map((placement) => ({ ...placement, sourcePath: 'gone.mkv' })) }
    })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toThrow(
      'The share no longer lists a file it was to transfer.',
    )
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'file-missing' })
  })

  it('reuses the share by digest on the target and files it once', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })

    const first = await instantTransferShare(deps, 'secret', input)
    expect(first?.transferId).toBeTruthy()
    expect(instantTransferFromDigest).toHaveBeenCalledWith(
      deps,
      'secret',
      expect.objectContaining({ storageId: 'target-1', digests: FILE.digests, sizeBytes: FILE.sizeBytes }),
    )
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ storageId: 'target-1', mediaKey: 'tmdb:movie:123' })

    const before = published.length
    const second = await instantTransferShare(deps, 'secret', input)
    expect(second?.transferId).toBe(first?.transferId)
    expect(instantTransferFromDigest).toHaveBeenCalledTimes(1)
    expect(published).toHaveLength(before)
  })

  it('returns nothing on a miss and records the attempt', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({ kind: 'miss' })

    await expect(instantTransferShare(deps, 'secret', input)).resolves.toBeNull()
    expect(published).toHaveLength(0)
    expect(memory.records()[0]).toMatchObject({
      status: 'failed',
      error: 'not-on-target',
    })
  })

  it('[spec: requests/cross-disk-instant-refused] records a copy the target drive refuses as failed', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({ kind: 'refused' })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toThrow('The target drive refused the copy.')
    expect(published).toHaveLength(0)
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'refused' })
  })

  it('returns nothing when the source share reports no digest', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [{ ...FILE, digests: undefined }])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })

    await expect(instantTransferShare(deps, 'secret', input)).resolves.toBeNull()
    expect(instantTransferFromDigest).not.toHaveBeenCalled()
    expect(published).toHaveLength(0)
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'no-digest' })
  })

  it('refuses when the target cannot reuse content by digest', async () => {
    const memory = memoryRepo()
    const deps = {
      shareTransfersRepo: memory.repo,
      storagesRepo: { listEnabled: async () => [TARGET, SOURCE] },
      storageGateways: {
        '123pan': { probe: async () => undefined },
        tianyi: { listShareFiles: vi.fn(), shareDigests: ['md5'], probe: async () => undefined },
      },
      mediaKinds: { acquisition: kinds },
      events: { publish: vi.fn() },
    } as unknown as Deps

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
    expect(memory.records()).toHaveLength(0)
  })

  it('refuses when the source cannot read shares', async () => {
    const memory = memoryRepo()
    const deps = makeDeps({
      repo: memory.repo,
      listShareFiles: vi.fn(),
      published: [],
      source: { listShareFiles: undefined },
    })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
  })

  it('[spec: requests/share-digest-trust] never tries a copy with digests the source drive does not vouch for', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published: [], source: { shareDigests: undefined } })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
    expect(listShareFiles).not.toHaveBeenCalled()
    expect(instantTransferFromDigest).not.toHaveBeenCalled()
  })

  it('[spec: requests/share-digest-trust] reads the md5 a listing leaves out only for the files it copies, once', async () => {
    const memory = memoryRepo()
    const bare = { ...FILE, digests: undefined }
    const extra = { id: 'nfo', path: 'Film.2023.1080p.nfo', sizeBytes: 10 }
    const listShareFiles = vi.fn(async () => [bare, extra])
    const readShareDigests = vi.fn(async (_config: unknown, value: { files: ShareFile[] }) =>
      value.files.map((file) => ({ ...file, digests: FILE.digests })),
    )
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published, source: { readShareDigests } })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })

    await expect(instantTransferShare(deps, 'secret', input)).resolves.toMatchObject({ action: 'instant' })
    expect(readShareDigests).toHaveBeenCalledTimes(1)
    expect(readShareDigests).toHaveBeenCalledWith(SOURCE_CONFIG, {
      url: RELEASE.downloadUrl,
      passcode: RELEASE.passcode,
      files: [bare],
    })
    expect(instantTransferFromDigest).toHaveBeenCalledWith(
      deps,
      'secret',
      expect.objectContaining({ digests: FILE.digests }),
    )
    expect(published).toHaveLength(1)
  })

  it('does not read digests again when the listing already covers what the target asks for', async () => {
    const memory = memoryRepo()
    const readShareDigests = vi.fn()
    const deps = makeDeps({
      repo: memory.repo,
      listShareFiles: vi.fn(async () => [FILE]),
      published: [],
      source: { readShareDigests },
    })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })

    await instantTransferShare(deps, 'secret', input)
    expect(readShareDigests).not.toHaveBeenCalled()
  })

  it('records a failed share whose files cannot be listed', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => {
      throw new Error('share gone')
    })
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toThrow('The share could not be read.')
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'share-unreadable' })
    expect(published).toHaveLength(0)
  })

  it('resumes a failed attempt and files it once', async () => {
    const memory = memoryRepo()
    const now = Date.now()
    await memory.repo.create({
      id: 'transfer-seed',
      requestId: input.requestId,
      indexerId: null,
      storageId: input.targetStorageId,
      mediaKey: input.mediaKey,
      category: null,
      releaseId: input.release.id,
      releaseTitle: input.release.title,
      shareUrl: input.release.downloadUrl ?? '',
      passcode: input.release.passcode ?? null,
      status: 'failed',
      error: 'not-on-target',
      progress: {},
      filedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })

    const result = await instantTransferShare(deps, 'secret', input)
    expect(result?.transferId).toBe('transfer-seed')
    expect(memory.records()[0]).toMatchObject({ status: 'completed', id: 'transfer-seed' })
    expect(published).toHaveLength(1)
  })

  it('records a failed share whose files do not match the film', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [{ id: 'nfo', path: 'Film.2023.1080p.nfo', sizeBytes: 10 }])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toThrow('No files in this share match')
    expect(memory.records()[0]).toMatchObject({
      status: 'failed',
      error: 'no-matching-files',
    })
    expect(published).toHaveLength(0)
  })

  it('keeps per-file progress so a retry leaves a confirmed part alone', async () => {
    // [spec: requests/cross-disk-instant-resumes]
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE_CD1, FILE_CD2])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest)
      .mockResolvedValueOnce({ kind: 'hit', objectKey: 'pt1', resultEtag: 'etag-1', saved: null })
      .mockResolvedValueOnce({ kind: 'miss' })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toBeInstanceOf(ShareTransferPartialError)
    const failed = memory.records()[0]
    expect(failed).toMatchObject({ status: 'failed' })
    expect(Object.values(failed.progress)).toEqual([{ phase: 'verified', id: 'etag-1' }])
    expect(published).toHaveLength(0)

    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'pt2',
      resultEtag: 'etag-2',
      saved: null,
    })
    const retried = await instantTransferShare(deps, 'secret', input)
    expect(retried?.transferId).toBe(failed.id)
    expect(instantTransferFromDigest).toHaveBeenCalledTimes(3)
    expect(vi.mocked(instantTransferFromDigest).mock.calls[2][2]).toMatchObject({
      objectKey: expect.stringContaining('pt2'),
    })
    expect(memory.records()[0]).toMatchObject({ status: 'completed', id: failed.id })
    expect(published).toHaveLength(2)
  })

  it('checks every file for a digest before transferring any, leaving no partial copy', async () => {
    // [spec: requests/cross-disk-instant-partial-miss]
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE_CD1, { ...FILE_CD2, digests: undefined }])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })

    await expect(instantTransferShare(deps, 'secret', input)).resolves.toBeNull()
    expect(instantTransferFromDigest).not.toHaveBeenCalled()
    expect(published).toHaveLength(0)
    expect(memory.records()[0]).toMatchObject({ status: 'failed' })
    expect(Object.keys(memory.records()[0].progress)).toHaveLength(0)
  })

  it('keeps a partially-transferred share partial when the missing part still misses on retry', async () => {
    // [spec: requests/cross-disk-instant-partial-miss]
    const memory = memoryRepo()
    const now = Date.now()
    await memory.repo.create({
      id: 'transfer-partial-miss',
      requestId: input.requestId,
      indexerId: null,
      storageId: input.targetStorageId,
      mediaKey: input.mediaKey,
      category: null,
      releaseId: input.release.id,
      releaseTitle: input.release.title,
      shareUrl: input.release.downloadUrl ?? '',
      passcode: input.release.passcode ?? null,
      status: 'failed',
      error: 'not-on-target',
      progress: { [PART_PATH]: { phase: 'verified', id: 'etag-1' } },
      filedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    const listShareFiles = vi.fn(async () => [FILE_CD1, FILE_CD2])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({ kind: 'miss' })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toBeInstanceOf(ShareTransferPartialError)
    expect(instantTransferFromDigest).toHaveBeenCalledTimes(1)
    expect(published).toHaveLength(0)
    const record = memory.records()[0]
    expect(record).toMatchObject({ status: 'failed', id: 'transfer-partial-miss' })
    expect(Object.values(record.progress)).toEqual([{ phase: 'verified', id: 'etag-1' }])
  })

  it('verifies a partially-transferred record whose result is unknown without rewriting it', async () => {
    // [spec: requests/cross-disk-instant-resumes]
    const memory = memoryRepo()
    const now = Date.now()
    await memory.repo.create({
      id: 'transfer-partial',
      requestId: input.requestId,
      indexerId: null,
      storageId: input.targetStorageId,
      mediaKey: input.mediaKey,
      category: null,
      releaseId: input.release.id,
      releaseTitle: input.release.title,
      shareUrl: input.release.downloadUrl ?? '',
      passcode: input.release.passcode ?? null,
      status: 'transferring',
      error: null,
      progress: { [PART_PATH]: { phase: 'verified', id: 'etag-1' } },
      filedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    const listShareFiles = vi.fn(async () => [FILE_CD1, FILE_CD2])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'pt2',
      resultEtag: 'etag-2',
      saved: null,
    })

    const result = await instantTransferShare(deps, 'secret', input)
    expect(result?.transferId).toBe('transfer-partial')
    expect(instantTransferFromDigest).toHaveBeenCalledTimes(1)
    expect(vi.mocked(instantTransferFromDigest).mock.calls[0][2]).toMatchObject({
      objectKey: expect.stringContaining('pt2'),
    })
    expect(memory.records()[0]).toMatchObject({ status: 'completed', id: 'transfer-partial' })
    expect(published).toHaveLength(2)
  })

  it('returns the completed transfer when a concurrent run created the record first', async () => {
    // [spec: requests/cross-disk-instant-resumes]
    const memory = memoryRepo()
    const now = Date.now()
    const completed: ShareTransferRecord = {
      id: 'concurrent-done',
      requestId: input.requestId,
      indexerId: null,
      storageId: input.targetStorageId,
      mediaKey: input.mediaKey,
      category: null,
      releaseId: input.release.id,
      releaseTitle: input.release.title,
      shareUrl: input.release.downloadUrl ?? '',
      passcode: input.release.passcode ?? null,
      status: 'completed',
      error: null,
      progress: {},
      filedAt: now,
      createdAt: now,
      updatedAt: now,
    }
    const repo = {
      ...memory.repo,
      findForRelease: vi
        .fn(async (): Promise<ShareTransferRecord | null> => null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(completed),
      create: vi.fn(async () => false),
    } as unknown as ShareTransfersRepo
    const listShareFiles = vi.fn(async () => [FILE])
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo, listShareFiles, published })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })

    const result = await instantTransferShare(deps, 'secret', input)
    expect(result?.transferId).toBe('concurrent-done')
    expect(listShareFiles).not.toHaveBeenCalled()
    expect(instantTransferFromDigest).not.toHaveBeenCalled()
  })

  it('strips an extraction code embedded in the share URL before recording and opening a digest copy', async () => {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published: [] })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })
    const release = { ...RELEASE, downloadUrl: 'https://cloud.189.cn/t/abc（访问码：z9y8）' }
    delete release.passcode

    await instantTransferShare(deps, 'secret', { ...input, release })
    expect(listShareFiles).toHaveBeenCalledWith(SOURCE_CONFIG, {
      url: 'https://cloud.189.cn/t/abc',
      passcode: 'z9y8',
    })
    expect(memory.records()[0]).toMatchObject({
      shareUrl: 'https://cloud.189.cn/t/abc',
      passcode: 'z9y8',
    })
  })
})

describe('an ingest attempt read back [spec: requests/manual-ingest-attempts]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, storageId) =>
      storageId === 'target-1' ? { record: TARGET, config: TARGET_CONFIG } : { record: SOURCE, config: SOURCE_CONFIG },
    )
  })

  it("names a copy of another drive's share an instant upload and says why it failed", async () => {
    const memory = memoryRepo()
    const deps = makeDeps({ repo: memory.repo, listShareFiles: vi.fn(async () => [FILE]), published: [] })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({ kind: 'miss' })
    await instantTransferShare(deps, 'secret', input)
    const id = memory.records()[0]?.id ?? ''

    expect(await getIngestAttempt(deps, id)).toMatchObject({
      id,
      kind: 'instant',
      storageName: '123 Pan',
      status: 'failed',
      reason: 'not-on-target',
    })
  })

  it('answers nothing for an id it does not hold', async () => {
    const deps = makeDeps({ repo: memoryRepo().repo, listShareFiles: vi.fn(async () => []), published: [] })
    expect(await getIngestAttempt(deps, 'missing')).toBeNull()
  })
})

describe('copyShareByDigests share URL normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, storageId) =>
      storageId === 'target-1' ? { record: TARGET, config: TARGET_CONFIG } : { record: SOURCE, config: SOURCE_CONFIG },
    )
  })

  function digestDeps() {
    const memory = memoryRepo()
    const listShareFiles = vi.fn(async () => [FILE])
    const deps = makeDeps({ repo: memory.repo, listShareFiles, published: [] })
    vi.mocked(instantTransferFromDigest).mockResolvedValue({
      kind: 'hit',
      objectKey: 'ok',
      resultEtag: 'etag',
      saved: null,
    })
    return { memory, listShareFiles, deps }
  }

  it('refuses a non-share release and a share without a download URL', async () => {
    for (const release of [
      { ...RELEASE, protocol: 'torrent' },
      { ...RELEASE, downloadUrl: null },
    ]) {
      const { memory, deps } = digestDeps()
      await expect(
        copyShareByDigests(deps, 'secret', { ...input, sourceStorageId: 'source-1', release }),
      ).rejects.toThrow('The release is not a share.')
      expect(memory.records()).toHaveLength(0)
    }
  })

  it('falls back to an embedded URL passcode when the explicit one is blank and trims a padded one', async () => {
    const blank = digestDeps()
    const blankRelease = {
      ...RELEASE,
      downloadUrl: 'https://cloud.189.cn/t/abc（访问码：z9y8）',
      passcode: '   ',
    }
    await copyShareByDigests(blank.deps, 'secret', {
      ...input,
      sourceStorageId: 'source-1',
      release: blankRelease,
    })
    expect(blank.listShareFiles).toHaveBeenCalledWith(SOURCE_CONFIG, {
      url: 'https://cloud.189.cn/t/abc',
      passcode: 'z9y8',
    })
    expect(blank.memory.records()[0]).toMatchObject({
      shareUrl: 'https://cloud.189.cn/t/abc',
      passcode: 'z9y8',
    })

    const padded = digestDeps()
    const paddedRelease = {
      ...RELEASE,
      downloadUrl: 'https://cloud.189.cn/t/abc（访问码：z9y8）',
      passcode: ' 9999 ',
    }
    await copyShareByDigests(padded.deps, 'secret', {
      ...input,
      sourceStorageId: 'source-1',
      release: paddedRelease,
    })
    expect(padded.listShareFiles).toHaveBeenCalledWith(SOURCE_CONFIG, {
      url: 'https://cloud.189.cn/t/abc',
      passcode: '9999',
    })
    expect(padded.memory.records()[0]).toMatchObject({
      shareUrl: 'https://cloud.189.cn/t/abc',
      passcode: '9999',
    })
  })
})

describe('a film copied from another drive’s share [spec: downloads/tasks/archive/fake-film-saved-by-drive]', () => {
  it.each([
    ['removes what it saved', { storageId: 'target-1', objectKey: 'Movies/Film.mkv', fileId: 'f1' }],
    ['leaves a file that was there before', null],
  ])('is not filed when it runs far shorter than the film, and %s', async (_, saved) => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, storageId) =>
      storageId === 'target-1' ? { record: TARGET, config: TARGET_CONFIG } : { record: SOURCE, config: SOURCE_CONFIG },
    )
    vi.mocked(storedFileAccess).mockResolvedValue({ kind: 'redirect', location: 'https://drive.test/film' })
    vi.mocked(readVideoLengthMs).mockResolvedValue(24 * 60_000)
    vi.mocked(instantTransferFromDigest).mockResolvedValue({ kind: 'hit', objectKey: 'ok', resultEtag: 'etag', saved })
    const memory = memoryRepo()
    const published: ArchivedFile[] = []
    const deps = makeDeps({ repo: memory.repo, listShareFiles: vi.fn(async () => [FILE]), published })
    const refusals = memoryReleaseRefusals()
    const film = { tmdbId: 123, title: 'Film', year: 2023, titles: ['Film'], runtimeMinutes: 150 }
    Object.assign(deps, {
      releaseRefusalsRepo: refusals,
      mediaKinds: { acquisition: [{ id: 'video', archiveSubject: async () => filmWork(film) }] },
    })
    for (const gateway of Object.values(deps.storageGateways ?? {})) Object.assign(gateway, { removeFile: vi.fn() })

    await expect(instantTransferShare(deps, 'secret', input)).rejects.toThrow('probably a fake')
    expect(published).toEqual(saved ? [saved] : [])
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'far-shorter-than-film' })
    expect(refusals.rows).toHaveLength(1)
  })
})
