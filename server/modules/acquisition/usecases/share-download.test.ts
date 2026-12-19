import type { Env } from '@server/env'
import type { ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { filmWork } from './kinds/video-archive'
import { startShareDownload } from './share-download'
import { ShareDownloadUnavailableError } from './share-source'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn() }
})

vi.mock('./download-streams', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./download-streams')>()
  return { ...actual, startStreamingDownload: vi.fn() }
})

import { resolveStorageConfig } from '@server/modules/storage'
import { startStreamingDownload } from './download-streams'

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
  listShareFiles: ReturnType<typeof vi.fn>
  createShareDownloadRequest?: ReturnType<typeof vi.fn>
  storages?: StorageRecord[]
}) {
  const gateway = {
    listShareFiles: input.listShareFiles,
    ...(input.createShareDownloadRequest ? { createShareDownloadRequest: input.createShareDownloadRequest } : {}),
    probe: async () => undefined,
  }
  return {
    storageGateways: { quark: gateway },
    storagesRepo: {
      listEnabled: vi.fn(async () => input.storages ?? [STORAGE]),
    },
    mediaKinds: { acquisition: kinds },
  } as unknown as Deps
}

const input = {
  requestId: 'request-1',
  requestedByUserId: 'member',
  indexerId: null,
  mediaKey: 'tmdb:movie:123',
  release: RELEASE,
  attempt: 'now',
}

const env = {} as Env

describe('startShareDownload [spec: requests/share-downloads]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
    vi.mocked(startStreamingDownload).mockResolvedValue({ id: 'download-1' } as never)
  })

  it('downloads the selected share file through the node proxy, keeping the passcode out of the node source', async () => {
    const listShareFiles = vi.fn(async () => [FILE])
    const createShareDownloadRequest = vi.fn(async () => ({ url: 'https://dl.quark.cn/file', headers: {} }))
    const deps = makeDeps({ listShareFiles, createShareDownloadRequest })

    const download = await startShareDownload(deps, env, input)
    expect(download).toEqual({ id: 'download-1' })
    expect(listShareFiles).toHaveBeenCalledWith(expect.anything(), {
      url: 'https://pan.quark.cn/s/abc',
      passcode: 'abcd',
    })
    expect(startStreamingDownload).toHaveBeenCalledTimes(1)
    const started = vi.mocked(startStreamingDownload).mock.calls[0]?.[4]
    expect(started).toMatchObject({
      shareSource: {
        storageId: 'storage-1',
        shareUrl: 'https://pan.quark.cn/s/abc',
        passcode: 'abcd',
        releaseId: 'airindex-share-1',
        files: [{ id: 'file-1', path: 'Film.2023.1080p.WEB-DL.H.264.mkv', sizeBytes: 4 * 1024 ** 3 }],
      },
      title: 'Film.2023.1080p.WEB-DL.H.264',
      requestId: 'request-1',
    })
    expect(started).not.toHaveProperty('http')
    expect(started).not.toHaveProperty('magnet')
  })

  it('refuses a share on a drive that cannot read files', async () => {
    const listShareFiles = vi.fn()
    const deps = makeDeps({ listShareFiles })

    await expect(startShareDownload(deps, env, input)).rejects.toThrow('cannot read share files')
    expect(listShareFiles).not.toHaveBeenCalled()
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('refuses a share whose files do not match the film', async () => {
    const listShareFiles = vi.fn(async () => [{ id: 'nfo', path: 'Film.2023.1080p.nfo', sizeBytes: 10 }])
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({ listShareFiles, createShareDownloadRequest })

    await expect(startShareDownload(deps, env, input)).rejects.toThrow('No files in this share match')
    expect(createShareDownloadRequest).not.toHaveBeenCalled()
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('refuses when the share cannot be listed', async () => {
    const listShareFiles = vi.fn(async () => {
      throw new Error('share gone')
    })
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({ listShareFiles, createShareDownloadRequest })

    await expect(startShareDownload(deps, env, input)).rejects.toThrow('The share could not be read.')
    expect(createShareDownloadRequest).not.toHaveBeenCalled()
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('refuses when no storage of the provider kind is connected', async () => {
    const listShareFiles = vi.fn()
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({ listShareFiles, createShareDownloadRequest, storages: [] })

    await expect(startShareDownload(deps, env, input)).rejects.toBeInstanceOf(ShareDownloadUnavailableError)
    await expect(startShareDownload(deps, env, input)).rejects.toThrow('No quark storage is connected')
    expect(listShareFiles).not.toHaveBeenCalled()
  })

  it('downloads every volume of a multi-part film through the one node task [spec: requests/share-multipart]', async () => {
    const CD1 = { id: 'cd1', path: 'Film 2023/Film.2023.CD1.mkv', sizeBytes: 4 * 1024 ** 3 }
    const CD2 = { id: 'cd2', path: 'Film 2023/Film.2023.CD2.mkv', sizeBytes: 4 * 1024 ** 3 }
    const listShareFiles = vi.fn(async () => [CD1, CD2])
    const createShareDownloadRequest = vi.fn(async () => ({ url: 'https://dl.quark.cn/file', headers: {} }))
    const deps = makeDeps({ listShareFiles, createShareDownloadRequest })

    const download = await startShareDownload(deps, env, input)
    expect(download).toEqual({ id: 'download-1' })
    expect(startStreamingDownload).toHaveBeenCalledTimes(1)
    const started = vi.mocked(startStreamingDownload).mock.calls[0]?.[4]
    expect(started).toMatchObject({
      shareSource: {
        storageId: 'storage-1',
        shareUrl: 'https://pan.quark.cn/s/abc',
        passcode: 'abcd',
        releaseId: 'airindex-share-1',
        files: [
          { id: 'cd1', path: 'Film 2023/Film.2023.CD1.mkv', sizeBytes: 4 * 1024 ** 3 },
          { id: 'cd2', path: 'Film 2023/Film.2023.CD2.mkv', sizeBytes: 4 * 1024 ** 3 },
        ],
      },
      title: 'Film.2023.1080p.WEB-DL.H.264',
      requestId: 'request-1',
    })
    expect(started).not.toHaveProperty('http')
    expect(started).not.toHaveProperty('magnet')
  })
})
