import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContentDigest, StorageConfig, StorageRecord } from '../ports'
import { DriveProofRequired } from '../ports'
import { instantTransferFromDigest } from './instant-transfer'

vi.mock('./storages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./storages')>()
  return { ...actual, resolveStorageConfig: vi.fn() }
})

import { resolveStorageConfig } from './storages'

const RECORD = {
  id: 'storage-1',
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
} as StorageRecord

const CONFIG = { kind: '123pan' } as unknown as StorageConfig

const MD5: ContentDigest = { algorithm: 'md5', value: 'd41d8cd98f00b204e9800998ecf8427e' }

const INPUT = {
  storageId: 'storage-1',
  objectKey: 'Films/Film.2023/Film.2023.1080p.mkv',
  fileName: 'Film.2023.1080p.mkv',
  sizeBytes: 4 * 1024 ** 3,
  digest: MD5,
}

function gateway(overrides: Record<string, unknown> = {}) {
  return {
    digests: { algorithms: ['md5'] },
    createMultipartUpload: vi.fn(),
    abortMultipartUpload: vi.fn(async () => undefined),
    probe: async () => undefined,
    listFiles: async () => ({ files: [], cursor: null }),
    locateUpload: async () => null,
    presignUploadPart: async () => ({ url: '', headers: {} }),
    completeMultipartUpload: async () => ({ etag: null }),
    ...overrides,
  }
}

describe('instantTransferFromDigest [spec: cloud-drives/instant-cross]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveStorageConfig).mockResolvedValue({ record: RECORD, config: CONFIG })
  })

  it('reports a hit and archives by digest without reading bytes', async () => {
    const drive = gateway({ createMultipartUpload: vi.fn(async () => ({ instant: true, resultEtag: 'etag' })) })
    const deps = { storageGateways: { '123pan': drive } }

    await expect(instantTransferFromDigest(deps as never, 'secret', INPUT)).resolves.toEqual({
      kind: 'hit',
      objectKey: INPUT.objectKey,
      resultEtag: 'etag',
    })
    expect(drive.createMultipartUpload).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ objectKey: INPUT.objectKey, totalBytes: INPUT.sizeBytes, digests: { md5: MD5.value } }),
    )
    expect(drive.abortMultipartUpload).not.toHaveBeenCalled()
  })

  it('hands the drive a hex digest in lowercase whatever case the share listed it in', async () => {
    const drive = gateway({ createMultipartUpload: vi.fn(async () => ({ instant: true, resultEtag: 'etag' })) })
    const deps = { storageGateways: { '123pan': drive } }
    const digest: ContentDigest = { algorithm: 'md5', value: MD5.value.toUpperCase() }

    await expect(instantTransferFromDigest(deps as never, 'secret', { ...INPUT, digest })).resolves.toMatchObject({
      kind: 'hit',
    })
    expect(drive.createMultipartUpload).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ digests: { md5: MD5.value } }),
    )
  })

  it('releases the temporary session and leaves nothing on a miss', async () => {
    const drive = gateway({
      createMultipartUpload: vi.fn(async () => ({ providerUploadId: 'upload-1', partSizeBytes: 1, partCount: 1 })),
    })
    const deps = { storageGateways: { '123pan': drive } }

    await expect(instantTransferFromDigest(deps as never, 'secret', INPUT)).resolves.toEqual({ kind: 'miss' })
    expect(drive.abortMultipartUpload).toHaveBeenCalledWith(CONFIG, {
      objectKey: INPUT.objectKey,
      providerUploadId: 'upload-1',
    })
  })

  it('never touches the destination for an incompatible digest', async () => {
    const drive = gateway({
      digests: { algorithms: ['md5', 'sha1'] },
      createMultipartUpload: vi.fn(async () => ({ instant: true, resultEtag: 'etag' })),
    })
    const deps = { storageGateways: { quark: drive } }
    vi.mocked(resolveStorageConfig).mockResolvedValue({
      record: { ...RECORD, kind: 'quark' },
      config: { ...CONFIG, kind: 'quark' },
    })

    await expect(instantTransferFromDigest(deps as never, 'secret', INPUT)).resolves.toEqual({ kind: 'miss' })
    expect(drive.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('misses when the drive has no digest reuse or a proof is requested', async () => {
    const noDigests = gateway({ digests: undefined, createMultipartUpload: vi.fn() })
    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': noDigests } } as never, 'secret', INPUT),
    ).resolves.toEqual({ kind: 'miss' })
    expect(noDigests.createMultipartUpload).not.toHaveBeenCalled()

    const proof = gateway({
      createMultipartUpload: vi.fn(async () => {
        throw new DriveProofRequired('key', 0, 7)
      }),
    })
    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': proof } } as never, 'secret', INPUT),
    ).resolves.toEqual({ kind: 'miss' })
    expect(proof.abortMultipartUpload).not.toHaveBeenCalled()
  })

  it('misses when the drive needs piece digests a single digest cannot provide', async () => {
    const drive = gateway({
      digests: { algorithms: ['md5'], partSizeBytes: 1024 * 1024 },
      createMultipartUpload: vi.fn(),
    })

    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': drive } } as never, 'secret', INPUT),
    ).resolves.toEqual({ kind: 'miss' })
    expect(drive.createMultipartUpload).not.toHaveBeenCalled()
  })

  it.each([
    ['sha1', 'sha1'],
    ['sha256', 'sha256'],
    ['gcid', 'gcid'],
  ] as const)('reuses a %s digest', async (algorithm, field) => {
    const drive = gateway({
      digests: { algorithms: [algorithm] },
      createMultipartUpload: vi.fn(async () => ({ instant: true, resultEtag: 'etag' })),
    })
    const digest: ContentDigest = { algorithm, value: 'x'.repeat(40) }

    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': drive } } as never, 'secret', { ...INPUT, digest }),
    ).resolves.toEqual({ kind: 'hit', objectKey: INPUT.objectKey, resultEtag: 'etag' })
    expect(drive.createMultipartUpload).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ digests: { [field]: digest.value } }),
    )
  })
})
