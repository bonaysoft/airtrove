import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import {
  type DownloadRecord,
  IngestAttemptFailedError,
  IngestMethodUnavailableError,
  ShareTransferError,
  transferShareRelease,
} from '@server/modules/acquisition'
import type { ShareTransferRecord } from '@server/modules/acquisition/ports'
import { copyShareByDigests } from '@server/modules/acquisition/usecases/share-digest-copy'
import type { StorageGateway, StorageRecord } from '@server/modules/storage'
import { memoryReleaseRefusals } from '@server/test-support/memory-release-refusals'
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
vi.mock('@server/modules/acquisition/usecases/share-digest-copy', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/share-digest-copy')>()),
  copyShareByDigests: vi.fn(),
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
  downloadUrl: 'https://drive.uc.cn/s/abc',
  magnetUrl: null,
  infoUrl: null,
  infoHash: null,
  categories: [],
  categoryIds: [],
  indexerFlags: [],
  imdbId: null,
  tmdbId: 1,
  tvdbId: null,
  provider: 'uc',
  passcode: 'pin',
}

function storage(id: string, kind: string): StorageRecord {
  return { id, name: `${kind} drive`, kind, isEnabled: true } as StorageRecord
}

const UC = storage('uc-1', 'uc')
const PAN = storage('pan-1', '123pan')
const S3 = storage('s3-1', 's3')

function transfer(overrides: Partial<ShareTransferRecord> = {}): ShareTransferRecord {
  return {
    id: 'transfer-1',
    requestId: REQUEST.id,
    indexerId: null,
    storageId: UC.id,
    mediaKey: REQUEST.mediaKey,
    category: null,
    releaseId: SHARE.id,
    releaseTitle: SHARE.title,
    shareUrl: 'https://drive.uc.cn/s/abc',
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
    spec: { title: 'Film 2026 720p' },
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
  const all = [UC, PAN, S3]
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
      uc: {
        listShareFiles: async () => [],
        shareDigests: ['md5'],
        transferShare: async () => undefined,
      },
      '123pan': { digests: { algorithms: ['md5'] } },
      s3: {},
    } as unknown as Record<string, StorageGateway>,
    releaseRefusalsRepo: memoryReleaseRefusals(),
    shareTransfersRepo: {
      findById: vi.fn(async (id: string) => transfers.find((record) => record.id === id) ?? null),
      findForRelease: vi.fn(async () => transfers[0] ?? null),
      listForRequest: vi.fn(async () => transfers),
    },
    downloadsRepo: { listForRequest: vi.fn(async () => input.downloads ?? []) },
  } as unknown as Deps
}

function attempt(deps: Deps, storageId = UC.id) {
  return attemptRequestRelease(deps, ENV, ADMIN, {
    requestId: REQUEST.id,
    releaseId: 'torrent:abc',
    storageId,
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

    await expect(attempt(deps)).resolves.toEqual({
      id: 'transfer-1',
      kind: 'transfer',
      releaseTitle: SHARE.title,
      storageName: 'uc drive',
      status: 'completed',
      reason: null,
      detail: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:01:00.000Z',
    })
    expect(transferShareRelease).toHaveBeenCalledWith(
      expect.anything(),
      'secret',
      expect.objectContaining({ targetStorageId: UC.id }),
    )
    expect(completeRequestOfTransferredFile).toHaveBeenCalledWith(deps, { downloadId: 'transfer-1' })
    expect(copyShareByDigests).not.toHaveBeenCalled()
  })

  it("[spec: requests/manual-ingest-chosen-only] copies another drive's share by digest onto the chosen drive and answers a miss without trying anything else", async () => {
    const deps = makeDeps({ transfers: [transfer({ status: 'failed', error: 'not-on-target', storageId: PAN.id })] })
    vi.mocked(copyShareByDigests).mockResolvedValue(null)

    const failure = await attempt(deps, PAN.id).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(IngestAttemptFailedError)
    expect((failure as IngestAttemptFailedError).reason).toBe('not-on-target')
    expect(copyShareByDigests).toHaveBeenCalledWith(
      expect.anything(),
      'secret',
      expect.objectContaining({ targetStorageId: PAN.id, sourceStorageId: UC.id }),
    )
    expect(transferShareRelease).not.toHaveBeenCalled()
    expect(completeRequestOfTransferredFile).not.toHaveBeenCalled()
  })

  it('[spec: requests/cross-disk-instant-refused] answers a copy the target drive refused with its reason and tries nothing else', async () => {
    const deps = makeDeps({ transfers: [transfer({ status: 'failed', error: 'refused', storageId: PAN.id })] })
    vi.mocked(copyShareByDigests).mockRejectedValue(new ShareTransferError('The target drive refused the copy.'))

    await expect(attempt(deps, PAN.id)).rejects.toMatchObject({ reason: 'refused' })
    expect(copyShareByDigests).toHaveBeenCalledTimes(1)
    expect(transferShareRelease).not.toHaveBeenCalled()
  })

  it('answers a failed transfer with the reason its record holds', async () => {
    const deps = makeDeps({ transfers: [transfer({ status: 'failed', error: 'share-unreadable' })] })
    vi.mocked(transferShareRelease).mockRejectedValue(new ShareTransferError('The share could not be read.'))

    await expect(attempt(deps)).rejects.toMatchObject({ reason: 'share-unreadable' })
  })

  it('refuses a drive that can take the share neither by transfer nor by digest, and never downloads it', async () => {
    await expect(attempt(makeDeps(), S3.id)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
    expect(transferShareRelease).not.toHaveBeenCalled()
    expect(copyShareByDigests).not.toHaveBeenCalled()
  })

  it('refuses a torrent, an unknown release, request or drive, and a member', async () => {
    await expect(attempt(makeDeps({ release: { ...SHARE, protocol: 'torrent' } }))).rejects.toBeInstanceOf(
      IngestMethodUnavailableError,
    )
    await expect(attempt(makeDeps({ release: null }))).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(attempt(makeDeps({ request: null }))).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(attempt(makeDeps(), 'missing')).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(
      attemptRequestRelease(makeDeps(), ENV, MEMBER, {
        requestId: REQUEST.id,
        releaseId: 'torrent:abc',
        storageId: UC.id,
      }),
    ).rejects.toBeInstanceOf(RequestForbiddenError)
  })

  it('refuses an instant copy when no storage of the share drive is connected', async () => {
    const deps = makeDeps()
    const repo = deps.storagesRepo as unknown as { listEnabled: ReturnType<typeof vi.fn> }
    repo.listEnabled.mockResolvedValue([PAN])
    await expect(attempt(deps, PAN.id)).rejects.toBeInstanceOf(IngestMethodUnavailableError)
  })
})

describe('listRequestAttempts', () => {
  it('[spec: requests/manual-ingest-attempts] lists transfers, instant copies and downloads, newest first, with the drive and the failure reason', async () => {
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
      ['download-1', 'download', 's3 drive', 'active', null, null],
      ['transfer-miss', 'instant', '123pan drive', 'failed', 'not-on-target', null],
      ['transfer-ok', 'transfer', 'uc drive', 'completed', null, null],
      ['transfer-gone', 'transfer', null, 'active', null, null],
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
