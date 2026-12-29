import type { Env } from '@server/env'
import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { CopyProgress, ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import { planArchive } from './archive'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { episodesWork } from './kinds/video-archive'
import { ingestShare } from './share-ingest'
import { ShareTransferError, transferShareRelease } from './share-transfer'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn(), instantTransferFromDigest: vi.fn() }
})

import { instantTransferFromDigest, resolveStorageConfig } from '@server/modules/storage'

const GB = 1024 ** 3
const WANTED = { seasonNumber: 1, episodeNumbers: [2, 3, 4] }

const SHARE: IndexerSearchItem = {
  id: 'season-share',
  downloadTarget: null,
  title: 'Show.S01.1080p.WEB-DL.H.264',
  fileName: null,
  indexer: 'AirIndex',
  size: 8 * GB,
  seeders: 0,
  leechers: null,
  files: 8,
  protocol: 'cloudshare',
  publishDate: null,
  downloadUrl: 'https://pan.quark.cn/s/season',
  magnetUrl: null,
  infoUrl: null,
  infoHash: null,
  categories: [],
  categoryIds: [],
  indexerFlags: [],
  imdbId: null,
  tmdbId: 77,
  tvdbId: null,
  provider: 'quark',
  passcode: 'pin',
}

const episode = (season: number, number: number, extra = ''): ShareFile => ({
  id: `s${season}e${number}${extra}`,
  path: `Show/Show.S0${season}E0${number}.1080p${extra}.mkv`,
  sizeBytes: GB,
  digests: [{ algorithm: 'md5', value: `${season}${number}`.padStart(32, '0') }],
})

const FILES: ShareFile[] = [
  episode(1, 1),
  episode(1, 2),
  episode(1, 3),
  episode(1, 4),
  episode(1, 5),
  episode(2, 3),
  { id: 'sample', path: 'Show/Sample/Show.S01E02.sample.mkv', sizeBytes: 1_000 },
  { id: 'nfo', path: 'Show/Show.S01.nfo', sizeBytes: 100 },
]

const STORAGE = {
  id: 'storage-1',
  name: 'Quark',
  kind: 'quark',
  isDefault: true,
  isEnabled: true,
} as unknown as StorageRecord
const CONFIG = { kind: 'quark', prefix: null, credentials: {}, options: {} } as unknown as StorageConfig

function memoryRepo(): { repo: ShareTransfersRepo; records(): ShareTransferRecord[] } {
  const rows = new Map<string, ShareTransferRecord>()
  const update = (id: string, expected: number, values: Partial<ShareTransferRecord>) => {
    const record = rows.get(id)
    if (!record || record.updatedAt !== expected) return null
    const updated = { ...record, ...values, updatedAt: expected + 1 }
    rows.set(id, updated)
    return updated
  }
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
            (row) => row.requestId === requestId && row.releaseId === releaseId && row.storageId === storageId,
          ) ?? null
        )
      },
      async resume(id, expected) {
        return update(id, expected, { status: 'transferring', error: null })
      },
      async saveProgress(id, progress, expected) {
        return update(id, expected, { progress: { ...progress } })
      },
      async complete(id, filedAt, expected) {
        return update(id, expected, { status: 'completed', error: null, filedAt })
      },
      async fail(id, error, expected) {
        return update(id, expected, { status: 'failed', error })
      },
    },
  }
}

const kinds: AcquisitionKind[] = [
  {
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
  },
]

function makeDeps(repo: ShareTransfersRepo, transfer: ReturnType<typeof vi.fn>, published: ArchivedFile[]) {
  return {
    shareTransfersRepo: repo,
    storageGateways: {
      quark: { listShareFiles: vi.fn(async () => FILES), transferShare: transfer, digests: { algorithms: ['md5'] } },
    },
    mediaKinds: { acquisition: kinds },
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
  mediaKey: 'tmdb:tv:77',
  release: SHARE,
  targetStorageId: 'storage-1',
  episodes: WANTED,
}

const filedEpisodes = (published: ArchivedFile[]) =>
  published.map((file) => /S01E(\d+)/.exec(file.objectKey)?.[1]).map(Number)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
})

describe('a whole-season share [spec: requests/season-share-episodes]', () => {
  it('places only the wanted episodes of the requested season and leaves out every other file', () => {
    const work = episodesWork({ tmdbId: 77, releaseTitle: SHARE.title, title: 'Show', year: 2026 }, WANTED)
    const plan = planArchive(
      FILES.map((file, fileIdx) => ({ path: file.path, sizeBytes: file.sizeBytes, fileIdx })),
      work,
    )
    expect(plan.placements.map((placement) => placement.episodeNumber)).toEqual([2, 3, 4])
    expect(Object.fromEntries(plan.leftOut.map((file) => [file.path, file.reason]))).toEqual({
      'Show/Show.S01E01.1080p.mkv': 'not-wanted-episode',
      'Show/Show.S01E05.1080p.mkv': 'not-wanted-episode',
      'Show/Show.S02E03.1080p.mkv': 'not-wanted-episode',
      'Show/Sample/Show.S01E02.sample.mkv': 'junk',
      'Show/Show.S01.nfo': 'not-media',
    })
  })

  it('reads an absolute episode number as an episode of the season the release names', () => {
    const work = episodesWork({ tmdbId: 77, releaseTitle: 'Show S01 1080p', title: 'Show', year: 2026 }, WANTED)
    const plan = planArchive(
      [
        { path: 'Show/第03集.mp4', sizeBytes: GB, fileIdx: 0 },
        { path: 'Show/第07集.mp4', sizeBytes: GB, fileIdx: 1 },
      ],
      work,
    )
    expect(plan.placements.map((placement) => placement.episodeNumber)).toEqual([3])
    expect(plan.leftOut).toEqual([{ path: 'Show/第07集.mp4', reason: 'not-wanted-episode' }])
  })

  it('copies each wanted episode on its own, keeps those that moved, and copies only the failed one again', async () => {
    const memory = memoryRepo()
    const published: ArchivedFile[] = []
    const copied: string[] = []
    let failing = 'f'
    const transfer = vi.fn(
      async (_config: unknown, call: { source: ShareFile; checkpoint(next: CopyProgress): Promise<void> }) => {
        if (call.source.id === 's1e3' && failing) {
          failing = ''
          throw new Error('drive busy')
        }
        copied.push(call.source.id)
        await call.checkpoint({ phase: 'verified', id: `copy-${call.source.id}` })
      },
    )
    const deps = makeDeps(memory.repo, transfer, published)

    const first = await transferShareRelease(deps, 'secret', input)
    expect(first.episodeNumbers).toEqual([2, 4])
    expect(copied).toEqual(['s1e2', 's1e4'])
    expect(filedEpisodes(published)).toEqual([2, 4])
    expect(memory.records()[0]).toMatchObject({ status: 'failed' })

    copied.length = 0
    published.length = 0
    const retry = await transferShareRelease(deps, 'secret', { ...input, episodes: { ...WANTED, episodeNumbers: [3] } })
    expect(retry).toEqual({ transferId: first.transferId, episodeNumbers: [3] })
    expect(copied).toEqual(['s1e3'])
    expect(filedEpisodes(published)).toEqual([3])
    expect(memory.records()[0]).toMatchObject({ status: 'completed' })

    copied.length = 0
    published.length = 0
    const again = await transferShareRelease(deps, 'secret', { ...input, episodes: { ...WANTED, episodeNumbers: [2] } })
    expect(again.episodeNumbers).toEqual([2])
    expect(copied).toEqual([])
    expect(filedEpisodes(published)).toEqual([2])
  })

  it('fails the share when no wanted episode could be moved', async () => {
    const memory = memoryRepo()
    const transfer = vi.fn(async () => {
      throw new Error('drive busy')
    })
    await expect(transferShareRelease(makeDeps(memory.repo, transfer, []), 'secret', input)).rejects.toBeInstanceOf(
      ShareTransferError,
    )
    expect(memory.records()[0]).toMatchObject({ status: 'failed' })
  })

  it('reuses each wanted episode by digest on its own and keeps the hits when one misses', async () => {
    const memory = memoryRepo()
    const published: ArchivedFile[] = []
    const target = { ...STORAGE, id: 'target-1', name: '123', kind: '123pan' } as StorageRecord
    const source = { ...STORAGE, id: 'source-1', name: 'Tianyi', kind: 'tianyi', isDefault: false } as StorageRecord
    vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, id) =>
      id === 'target-1'
        ? { record: target, config: { ...CONFIG, kind: '123pan' } as StorageConfig }
        : { record: source, config: { ...CONFIG, kind: 'tianyi' } as StorageConfig },
    )
    vi.mocked(instantTransferFromDigest).mockImplementation(async (_deps, _secret, call) =>
      call.objectKey.includes('S01E03')
        ? { kind: 'miss' }
        : { kind: 'hit', objectKey: call.objectKey, resultEtag: 'e', saved: null },
    )
    const deps = {
      ...makeDeps(memory.repo, vi.fn(), published),
      storagesRepo: { listEnabled: async () => [target, source] },
      storageGateways: {
        '123pan': { digests: { algorithms: ['md5'] } },
        tianyi: { listShareFiles: vi.fn(async () => FILES), shareDigests: ['md5'] },
      },
    } as unknown as Deps
    const release = { ...SHARE, provider: 'tianyi', downloadUrl: 'https://cloud.189.cn/t/season' }
    const bring = (episodeNumbers: number[]) =>
      ingestShare(deps, { connectorCredentialsSecret: 'secret' } as Env, {
        release,
        storage: target,
        mediaKey: input.mediaKey,
        requestId: input.requestId,
        indexerId: null,
        episodes: { ...WANTED, episodeNumbers },
      })

    const first = await bring(WANTED.episodeNumbers)
    expect(first?.episodeNumbers).toEqual([2, 4])
    expect(filedEpisodes(published)).toEqual([2, 4])
    expect(memory.records()[0]).toMatchObject({ status: 'failed', error: 'not-on-target' })

    vi.mocked(instantTransferFromDigest).mockClear()
    published.length = 0
    const retry = await bring([2, 3])
    expect(retry?.episodeNumbers).toEqual([2])
    expect(instantTransferFromDigest).toHaveBeenCalledTimes(1)
    expect(filedEpisodes(published)).toEqual([2])

    expect(await bring([3])).toBeNull()
  })
})
