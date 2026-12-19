import type { StorageConfig, StorageRecord, StoredFileRequest } from '@server/modules/storage'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { openShareDownloadSource, ShareDownloadUnavailableError } from './share-source'
import { issueShareSourceToken } from './share-source-token'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn() }
})

import { resolveStorageConfig } from '@server/modules/storage'

const SECRET = '0123456789abcdef0123456789abcdef'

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

const FILE = { id: 'file-1', path: 'Film.mkv', sizeBytes: 4 }

function download(overrides: Record<string, unknown> = {}) {
  return {
    id: 'download-1',
    downloaderId: 'downloader-1',
    status: 'submitted',
    spec: {
      sourceType: 'http',
      uri: 'https://app.test/api/downloads/download-1/share-source',
      shareSource: {
        storageId: 'storage-1',
        shareUrl: 'https://pan.quark.cn/s/abc',
        passcode: 'abcd',
        releaseId: 'share-1',
        files: [FILE],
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

function token(
  claims: Partial<{
    downloadId: string
    downloaderId: string
    fileId: string
    filePath: string
    fileSizeBytes: number
  }> = {},
) {
  return issueShareSourceToken(SECRET, {
    downloadId: claims.downloadId ?? 'download-1',
    downloaderId: claims.downloaderId ?? 'downloader-1',
    fileId: claims.fileId ?? FILE.id,
    filePath: claims.filePath ?? FILE.path,
    fileSizeBytes: claims.fileSizeBytes ?? FILE.sizeBytes,
  })
}

describe('openShareDownloadSource [spec: requests/share-downloads]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: STORAGE, config: CONFIG })
  })

  it('proxies the share file with a token bound to the download, node and file', async () => {
    const createShareDownloadRequest = vi.fn(
      async (): Promise<StoredFileRequest> => ({
        url: 'https://dl.quark.cn/file',
        headers: { Cookie: 'private' },
      }),
    )
    const fetch = vi.fn(async () => new Response('bytes'))
    const deps = makeDeps({ createShareDownloadRequest, fetch })

    const response = await openShareDownloadSource(
      deps,
      { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' },
      'download-1',
      { method: 'GET', token: await token() },
    )
    expect(response.status).toBe(200)
    expect(createShareDownloadRequest).toHaveBeenCalledWith(expect.anything(), {
      url: 'https://pan.quark.cn/s/abc',
      passcode: 'abcd',
      file: FILE,
    })
    expect(fetch).toHaveBeenCalledWith(
      { url: 'https://dl.quark.cn/file', headers: { Cookie: 'private' } },
      { method: 'GET', range: undefined },
    )
  })

  it('forwards a Range request for a valid token so the node can resume', async () => {
    const createShareDownloadRequest = vi.fn(async () => ({ url: 'https://dl.quark.cn/file', headers: {} }))
    const fetch = vi.fn(async () => new Response('bytes'))
    const deps = makeDeps({ createShareDownloadRequest, fetch })

    const response = await openShareDownloadSource(
      deps,
      { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' },
      'download-1',
      { method: 'GET', range: 'bytes=10-', token: await token() },
    )
    expect(response.status).toBe(200)
    expect(fetch).toHaveBeenCalledWith(
      { url: 'https://dl.quark.cn/file', headers: {} },
      { method: 'GET', range: 'bytes=10-' },
    )
  })

  it.each([
    ['another download', () => token({ downloadId: 'download-2' })],
    ['another node', () => token({ downloaderId: 'downloader-2' })],
    ['another file', () => token({ fileId: 'file-2' })],
  ])('rejects a token bound to %s', async (_label, makeToken) => {
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({ createShareDownloadRequest })

    await expect(
      openShareDownloadSource(deps, { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' }, 'download-1', {
        method: 'GET',
        token: await makeToken(),
      }),
    ).rejects.toMatchObject({ name: 'InvalidShareSourceTokenError' })
    expect(createShareDownloadRequest).not.toHaveBeenCalled()
  })

  it('rejects a token that has expired', async () => {
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({ createShareDownloadRequest })
    const expired = await issueShareSourceToken(
      SECRET,
      {
        downloadId: 'download-1',
        downloaderId: 'downloader-1',
        fileId: FILE.id,
        filePath: FILE.path,
        fileSizeBytes: FILE.sizeBytes,
      },
      0,
      -1,
    )

    await expect(
      openShareDownloadSource(deps, { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' }, 'download-1', {
        method: 'GET',
        token: expired,
      }),
    ).rejects.toMatchObject({ name: 'InvalidShareSourceTokenError' })
    expect(createShareDownloadRequest).not.toHaveBeenCalled()
  })

  it('rejects a token signed with another secret', async () => {
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({ createShareDownloadRequest })
    const forged = await issueShareSourceToken('another-secret-abcdef0123456789', {
      downloadId: 'download-1',
      downloaderId: 'downloader-1',
      fileId: FILE.id,
      filePath: FILE.path,
      fileSizeBytes: FILE.sizeBytes,
    })

    await expect(
      openShareDownloadSource(deps, { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' }, 'download-1', {
        method: 'GET',
        token: forged,
      }),
    ).rejects.toMatchObject({ name: 'InvalidShareSourceTokenError' })
  })

  it('refuses a share the drive cannot read', async () => {
    const deps = makeDeps({})

    await expect(
      openShareDownloadSource(deps, { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' }, 'download-1', {
        method: 'GET',
        token: await token(),
      }),
    ).rejects.toThrow('cannot read share files')
  })

  it('refuses once the download no longer needs its source', async () => {
    const createShareDownloadRequest = vi.fn()
    const deps = makeDeps({
      download: { status: 'completed' },
      createShareDownloadRequest,
    })

    await expect(
      openShareDownloadSource(deps, { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' }, 'download-1', {
        method: 'GET',
        token: await token(),
      }),
    ).rejects.toThrow('no longer needs its source')
    expect(createShareDownloadRequest).not.toHaveBeenCalled()
  })

  it('wraps an unreadable share in a clear error', async () => {
    const createShareDownloadRequest = vi.fn(async () => {
      throw new Error('share gone')
    })
    const deps = makeDeps({ createShareDownloadRequest })

    await expect(
      openShareDownloadSource(deps, { tokenSecret: SECRET, credentialsSecret: 'credentials-secret' }, 'download-1', {
        method: 'GET',
        token: await token(),
      }),
    ).rejects.toBeInstanceOf(ShareDownloadUnavailableError)
  })
})
