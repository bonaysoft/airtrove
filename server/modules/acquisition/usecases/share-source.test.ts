import type { StorageConfig, StorageRecord, StoredFileRequest } from '@server/modules/storage'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { openShareDownloadSource, ShareDownloadUnavailableError } from './share-source'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn() }
})

import { resolveStorageConfig } from '@server/modules/storage'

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

const CONFIG = { kind: 'quark', credentials: {} } as unknown as StorageConfig

function download(overrides: Record<string, unknown> = {}) {
  return {
    id: 'download-1',
    status: 'submitted',
    spec: {
      sourceType: 'http',
      uri: 'https://app.test/api/downloads/download-1/share-source',
      shareSource: {
        storageId: 'storage-1',
        shareUrl: 'https://pan.quark.cn/s/abc',
        passcode: 'abcd',
        releaseId: 'share-1',
        file: { id: 'file-1', path: 'Film.mkv', sizeBytes: 4 },
      },
    },
    ...overrides,
  }
}

function makeDeps(input: {
  download?: Record<string, unknown>
  createShareDownloadRequest?: ReturnType<typeof vi.fn>
  fetch?: ReturnType<typeof vi.fn>
}) {
  const gateway = {
    probe: async () => undefined,
    ...(input.createShareDownloadRequest ? { createShareDownloadRequest: input.createShareDownloadRequest } : {}),
  }
  return {
    downloadsRepo: { findById: vi.fn(async () => download(input.download)) },
    storageGateways: { quark: gateway },
    storedFileProxy: { fetch: input.fetch ?? vi.fn(async () => new Response('bytes')) },
  } as unknown as Deps
}

describe('openShareDownloadSource [spec: requests/share-downloads]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  it('proxies the share file with the drive credentials held server-side', async () => {
    const createShareDownloadRequest = vi.fn(
      async (): Promise<StoredFileRequest> => ({
        url: 'https://dl.quark.cn/file',
        headers: { Cookie: 'private' },
      }),
    )
    const fetch = vi.fn(async () => new Response('bytes'))
    const deps = makeDeps({ createShareDownloadRequest, fetch })

    const response = await openShareDownloadSource(deps, 'secret', 'download-1', { method: 'GET' })
    expect(response.status).toBe(200)
    expect(createShareDownloadRequest).toHaveBeenCalledWith(expect.anything(), {
      url: 'https://pan.quark.cn/s/abc',
      passcode: 'abcd',
      file: { id: 'file-1', path: 'Film.mkv', sizeBytes: 4 },
    })
    expect(fetch).toHaveBeenCalledWith(
      { url: 'https://dl.quark.cn/file', headers: { Cookie: 'private' } },
      { method: 'GET', range: undefined },
    )
  })

  it('refuses a share the drive cannot read', async () => {
    const deps = makeDeps({})

    await expect(openShareDownloadSource(deps, 'secret', 'download-1', { method: 'GET' })).rejects.toThrow(
      'cannot read share files',
    )
  })

  it('refuses once the download no longer needs its source', async () => {
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({
      download: { status: 'completed' },
      createShareDownloadRequest,
    })

    await expect(openShareDownloadSource(deps, 'secret', 'download-1', { method: 'GET' })).rejects.toThrow(
      'no longer needs its source',
    )
    expect(createShareDownloadRequest).not.toHaveBeenCalled()
  })

  it('wraps an unreadable share in a clear error', async () => {
    const createShareDownloadRequest = vi.fn(async () => {
      throw new Error('share gone')
    })
    const deps = makeDeps({ createShareDownloadRequest })

    await expect(openShareDownloadSource(deps, 'secret', 'download-1', { method: 'GET' })).rejects.toBeInstanceOf(
      ShareDownloadUnavailableError,
    )
  })
})
