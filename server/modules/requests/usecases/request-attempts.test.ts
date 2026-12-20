import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import {
  type DownloadRecord,
  IngestAttemptFailedError,
  IngestMethodUnavailableError,
  instantTransferShare,
  ShareDownloadUnavailableError,
  ShareTransferError,
  transferShareRelease,
} from '@server/modules/acquisition'
import type { ShareTransferRecord } from '@server/modules/acquisition/ports'
import { startShareDownload } from '@server/modules/acquisition/usecases/share-download'
import type { StorageGateway, StorageRecord } from '@server/modules/storage'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RequestForbiddenError } from '../errors'
import type { Deps } from './deps'
import { attemptRequestRelease, listRequestAttempts } from './request-attempts'
import { completeRequestOfTransferredFile } from './request-fulfilment'
import { assertRequestFulfillable } from './requests'

vi.mock('@server/modules/acquisition/usecases/share-transfer', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/share-transfer')>()),
  transferShareRelease: vi.fn(),
}))
vi.mock('@server/modules/acquisition/usecases/instant-share-transfer', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/instant-share-transfer')>()),
  instantTransferShare: vi.fn(),
}))
vi.mock('@server/modules/acquisition/usecases/share-download', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/share-download')>()),
  startShareDownload: vi.fn(),
}))
vi.mock('./requests', async (original) => ({
  ...(await original<typeof import('./requests')>()),
  assertRequestFulfillable: vi.fn(),
}))
vi.mock('./request-fulfilment', async (original) => ({
  ...(await original<typeof import('./request-fulfilment')>()),
  completeRequestOfTransferredFile: vi.fn(),
}))

const ADMIN = { userId: 'admin-1', isAdmin: true }
const MEMBER = { userId: 'member-1', isAdmin: false }
const ENV = { connectorCredentialsSecret: 'secret' } as Env
const REQUEST = { id: 'request-1', mediaKey: 'tmdb:movie:1', requestedByUserId: 'member-1' }

const SHARE: IndexerSearchItem = {
  id: 'share-1',
  downloadTarget: null,
  title: 'Film 2026 1080p WEB-DL',
  fileName: null,
  indexer: 'AirIndex',
  size: 1,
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
  tmdbId: 1,
  tvdbId: null,
  provider: 'quark',
  passcode: 'pin',
}

function storage(id: string, kind: string): StorageRecord {
  return { id, name: `${kind} drive`, kind, isEnabled: true } as StorageRecord
}

const QUARK = storage('quark-1', 'quark')
const PAN = storage('pan-1', '123pan')
const S3 = storage('s3-1', 's3')

function transfer(overrides: Partial<ShareTransferRecord> = {}): ShareTransferRecord {
  return {
    id: 'transfer-1',
    requestId: REQUEST.id,
    indexerId: null,
    storageId: QUARK.id,
    mediaKey: REQUEST.mediaKey,
    category: null,
    releaseId: SHARE.id,
    releaseTitle: SHARE.title,
    shareUrl: 'https://pan.quark.cn/s/abc',
    passcode: 'pin',
    status: 'completed',
    error: null,
    progress: {},
    filedAt: 1,
    createdAt: Date.parse('2026-12-01T00:00:00Z'),
    updatedAt: Date.parse('2026-12-01T00:01:00Z'),
    ...overrides,
  }
}

function download(overrides: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    id: 'download-1',
    storageId: S3.id,
    spec: { title: 'Film 2026 720p', shareSource: { provider: 'quark' } },
    status: 'downloading',
    resultName: null,
    error: null,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  } as DownloadRecord
}

function makeDeps(
  input: {
    release?: IndexerSearchItem | null
    transfers?: ShareTransferRecord[]
    downloads?: DownloadRecord[]
    request?: typeof REQUEST | null
  } = {},
) {
  const transfers = input.transfers ?? []
  const all = [QUARK, PAN, S3]
  return {
    releaseSearchesRepo: {
      findRelease: vi.fn(async () =>
        input.release === null ? null : { item: input.release ?? SHARE, expiresAt: '2026-12-31T00:00:00Z' },
      ),
    },
    requestsRepo: { get: vi.fn(async () => (input.request === null ? null : (input.request ?? REQUEST))) },
    storagesRepo: {
      get: vi.fn(async (id: string) => all.find((record) => record.id === id) ?? null),
      getEnabled: vi.fn(async (id: string) => all.find((record) => record.id === id) ?? null),
      listEnabled: vi.fn(async () => all),
    },
    storageGateways: {
      quark: {
        listShareFiles: async () => [],
        shareDigest: 'md5',
        transferShare: async () => undefined,
        createShareDownloadRequest: async () => ({ url: '', headers: {} }),
      },
      '123pan': { digests: { algorithms: ['md5'] } },
      s3: {},
    } as unknown as Record<string, StorageGateway>,
    shareTransfersRepo: {
      findById: vi.fn(async (id: string) => transfers.find((record) => record.id === id) ?? null),
      findForRelease: vi.fn(async () => transfers[0] ?? null),
      listForRequest: vi.fn(async () => transfers),
    },
    downloadsRepo: { listForRequest: vi.fn(async () => input.downloads ?? []) },
  } as unknown as Deps
}

function attempt(deps: Deps, method: 'transfer' | 'instant' | 'download', storageId = QUARK.id) {
  return attemptRequestRelease(deps, ENV, ADMIN, 'key-1', {
    requestId: REQUEST.id,
    releaseId: 'torrent:abc',
    storageId,
    method,
  })
}

describe('attemptRequestRelease', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(assertRequestFulfillable).mockResolvedValue(REQUEST as never)
  })

  it('transfers a same-drive share and completes the request', async () => {
    const deps = makeDeps({ transfers: [transfer()] })
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' } as never)

    await expect(attempt(deps, 'transfer')).resolves.toEqual({
      id: 'transfer-1',
      kind: 'share',
      releaseTitle: SHARE.title,
      storageName: 'quark drive',
      status: 'completed',
      reason: null,
      detail: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:01:00.000Z',
    })
    expect(transferShareRelease).toHaveBeenCalledWith(
      expect.anything(),
      'secret',
      expect.objectContaining({ targetStorageId: QUARK.id }),
    )
    expect(completeRequestOfTransferredFile).toHaveBeenCalledWith(deps, { downloadId: 'transfer-1' })
    expect(instantTransferShare).not.toHaveBeenCalled()
    expect(startShareDownload).not.toHaveBeenCalled()
  })

  it('tries an instant copy from the share drive and answers a miss without trying anything else', async () => {
    const deps = makeDeps({ transfers: [transfer({ status: 'failed', error: 'not-on-target', storageId: PAN.id })] })
    vi.mocked(instantTransferShare).mockResolvedValue(null)

    const failure = await attempt(deps, 'instant', PAN.id).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(IngestAttemptFailedError)
    expect((failure as IngestAttemptFailedError).reason).toBe('not-on-target')
    expect(instantTransferShare).toHaveBeenCalledWith(
      expect.anything(),
      'secret',
      expect.objectContaining({ targetStorageId: PAN.id, sourceStorageId: QUARK.id }),
    )
    expect(transferShareRelease).not.toHaveBeenCalled()
    expect(startShareDownload).not.toHaveBeenCalled()
    expect(completeRequestOfTransferredFile).not.toHaveBeenCalled()
  })

  it('answers a failed transfer with the reason its record holds', async () => {
    const deps = makeDeps({ transfers: [transfer({ status: 'failed', error: 'share-unreadable' })] })
    vi.mocked(transferShareRelease).mockRejectedValue(new ShareTransferError('The share could not be read.'))

    await expect(attempt(deps, 'transfer')).rejects.toMatchObject({ reason: 'share-unreadable' })
  })

  it('downloads a readable share through a node onto the chosen drive', async () => {
    const deps = makeDeps()
    vi.mocked(startShareDownload).mockResolvedValue(download())

    await expect(attempt(deps, 'download', S3.id)).resolves.toMatchObject({
      id: 'download-1',
      kind: 'share-download',
      storageName: 's3 drive',
      status: 'active',
    })
    expect(startShareDownload).toHaveBeenCalledWith(
      expect.anything(),
      ENV,
      expect.objectContaining({ storageId: S3.id, attempt: 'key-1', requestedByUserId: 'member-1' }),
    )
  })

  it('answers a share no node can read without a reason code', async () => {
    const deps = makeDeps()
    vi.mocked(startShareDownload).mockRejectedValue(new ShareDownloadUnavailableError('No node is online.'))

    await expect(attempt(deps, 'download', S3.id)).rejects.toMatchObject({
      reason: null,
      message: 'No node is online.',
    })
  })

  it('passes on an error that is not a failed attempt', async () => {
    const deps = makeDeps()
    vi.mocked(startShareDownload).mockRejectedValue(new Error('database down'))

    await expect(attempt(deps, 'download', S3.id)).rejects.toThrow('database down')
  })

  it('refuses a way the chosen drive cannot bring the share in', async () => {
    await expect(attempt(makeDeps(), 'transfer', PAN.id)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
    await expect(attempt(makeDeps(), 'instant', S3.id)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
    expect(transferShareRelease).not.toHaveBeenCalled()
    expect(instantTransferShare).not.toHaveBeenCalled()
  })

  it('refuses a torrent, an unknown release, request or drive, and a member', async () => {
    await expect(attempt(makeDeps({ release: { ...SHARE, protocol: 'torrent' } }), 'download')).rejects.toBeInstanceOf(
      IngestMethodUnavailableError,
    )
    await expect(attempt(makeDeps({ release: null }), 'transfer')).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(attempt(makeDeps({ request: null }), 'transfer')).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(attempt(makeDeps(), 'transfer', 'missing')).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(
      attemptRequestRelease(makeDeps(), ENV, MEMBER, 'key-1', {
        requestId: REQUEST.id,
        releaseId: 'torrent:abc',
        storageId: QUARK.id,
        method: 'transfer',
      }),
    ).rejects.toBeInstanceOf(RequestForbiddenError)
  })

  it('refuses an instant copy when no storage of the share drive is connected', async () => {
    const deps = makeDeps()
    const repo = deps.storagesRepo as unknown as { listEnabled: ReturnType<typeof vi.fn> }
    repo.listEnabled.mockResolvedValue([PAN])
    await expect(attempt(deps, 'instant', PAN.id)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
  })
})

describe('listRequestAttempts', () => {
  it('lists share transfers and downloads, newest first, with the drive and the failure reason', async () => {
    const deps = makeDeps({
      transfers: [
        transfer({ id: 'transfer-ok' }),
        transfer({
          id: 'transfer-miss',
          storageId: PAN.id,
          status: 'failed',
          error: 'not-on-target',
          createdAt: Date.parse('2026-12-01T12:00:00Z'),
        }),
        transfer({ id: 'transfer-gone', storageId: 'gone', status: 'transferring', error: 'no-digest' }),
      ],
      downloads: [
        download(),
        download({
          id: 'download-2',
          storageId: null,
          spec: { title: undefined } as DownloadRecord['spec'],
          resultName: 'film.mkv',
          status: 'failed',
          error: 'tracker down',
          createdAt: '2026-11-30T00:00:00.000Z',
        }),
      ],
    })

    const attempts = await listRequestAttempts(deps, ADMIN, REQUEST.id)

    expect(
      attempts.map((item) => [item.id, item.kind, item.storageName, item.status, item.reason, item.detail]),
    ).toEqual([
      ['download-1', 'share-download', 's3 drive', 'active', null, null],
      ['transfer-miss', 'share', '123pan drive', 'failed', 'not-on-target', null],
      ['transfer-ok', 'share', 'quark drive', 'completed', null, null],
      ['transfer-gone', 'share', null, 'active', null, null],
      ['download-2', 'download', null, 'failed', null, 'tracker down'],
    ])
    expect(attempts.at(-1)?.releaseTitle).toBe('film.mkv')
  })

  it('shows a member nothing and refuses an unknown request', async () => {
    await expect(listRequestAttempts(makeDeps(), MEMBER, REQUEST.id)).rejects.toBeInstanceOf(RequestForbiddenError)
    await expect(listRequestAttempts(makeDeps({ request: null }), ADMIN, REQUEST.id)).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
  })
})
