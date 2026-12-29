import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContentDigest, StorageConfig, StorageRecord } from '../ports'
import { DriveProofRequired } from '../ports'
import { instantFromDigests, instantTransferFromDigest } from './instant-transfer'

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
  digests: [MD5],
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
    const drive = gateway({
      createMultipartUpload: vi.fn(async () => ({ instant: true, providerUploadId: 'file-1', resultEtag: 'etag' })),
    })
    const deps = { storageGateways: { '123pan': drive } }

    await expect(instantTransferFromDigest(deps as never, 'secret', INPUT)).resolves.toEqual({
      kind: 'hit',
      objectKey: INPUT.objectKey,
      resultEtag: 'etag',
      saved: { storageId: 'storage-1', objectKey: INPUT.objectKey, fileId: 'file-1' },
    })
    expect(drive.createMultipartUpload).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ objectKey: INPUT.objectKey, totalBytes: INPUT.sizeBytes, digests: { md5: MD5.value } }),
    )
    expect(drive.abortMultipartUpload).not.toHaveBeenCalled()
  })

  it('does not claim a file that was on the drive before as its own', async () => {
    const drive = gateway({
      createMultipartUpload: vi.fn(async () => ({ instant: true, providerUploadId: 'file-1', resultEtag: 'etag' })),
      locateUpload: async () => INPUT.objectKey,
    })
    const deps = { storageGateways: { '123pan': drive } }
    await expect(instantTransferFromDigest(deps as never, 'secret', INPUT)).resolves.toMatchObject({
      kind: 'hit',
      saved: null,
    })
  })

  it('copies nothing when the drive cannot say whether the place is taken', async () => {
    const drive = gateway({
      locateUpload: async () => {
        throw new Error('drive is down')
      },
    })
    const deps = { storageGateways: { '123pan': drive } }
    await expect(instantTransferFromDigest(deps as never, 'secret', INPUT)).resolves.toEqual({ kind: 'refused' })
    expect(drive.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('hands the drive a hex digest in lowercase whatever case the share listed it in', async () => {
    const drive = gateway({
      createMultipartUpload: vi.fn(async () => ({ instant: true, providerUploadId: 'file-1', resultEtag: 'etag' })),
    })
    const deps = { storageGateways: { '123pan': drive } }
    const digest: ContentDigest = { algorithm: 'md5', value: MD5.value.toUpperCase() }

    await expect(
      instantTransferFromDigest(deps as never, 'secret', { ...INPUT, digests: [digest] }),
    ).resolves.toMatchObject({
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
      createMultipartUpload: vi.fn(async () => ({ instant: true, providerUploadId: 'file-1', resultEtag: 'etag' })),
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
      createMultipartUpload: vi.fn(async () => ({ instant: true, providerUploadId: 'file-1', resultEtag: 'etag' })),
    })
    const digest: ContentDigest = { algorithm, value: 'x'.repeat(40) }

    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': drive } } as never, 'secret', {
        ...INPUT,
        digests: [digest],
      }),
    ).resolves.toEqual({
      kind: 'hit',
      objectKey: INPUT.objectKey,
      resultEtag: 'etag',
      saved: { storageId: 'storage-1', objectKey: INPUT.objectKey, fileId: 'file-1' },
    })
    expect(drive.createMultipartUpload).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ digests: { [field]: digest.value } }),
    )
  })

  it('sends every whole-file digest the drive asks for when all are known', async () => {
    const drive = gateway({
      digests: { algorithms: ['md5', 'sha1'] },
      createMultipartUpload: vi.fn(async () => ({ instant: true, providerUploadId: 'file-1', resultEtag: 'etag' })),
    })
    const sha1: ContentDigest = { algorithm: 'sha1', value: 'A'.repeat(40) }

    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': drive } } as never, 'secret', {
        ...INPUT,
        digests: [MD5, sha1],
      }),
    ).resolves.toMatchObject({ kind: 'hit' })
    expect(drive.createMultipartUpload).toHaveBeenCalledWith(
      CONFIG,
      expect.objectContaining({ digests: { md5: MD5.value, sha1: 'a'.repeat(40) } }),
    )
  })

  it('answers a refusal when the drive refuses the copy rather than a hit or a miss', async () => {
    const drive = gateway({
      createMultipartUpload: vi.fn(async () => {
        throw new Error('The drive refused the operation.')
      }),
    })

    await expect(
      instantTransferFromDigest({ storageGateways: { '123pan': drive } } as never, 'secret', {
        ...INPUT,
        sizeBytes: 34.7 * 1024 ** 3,
      }),
    ).resolves.toEqual({ kind: 'refused' })
    expect(drive.abortMultipartUpload).not.toHaveBeenCalled()
  })
})

describe('instantFromDigests [spec: cloud-drives/instant-cross] [spec: requests/cross-disk-instant]', () => {
  it('tries a copy only when every whole-file digest the target asks for is known', () => {
    expect(instantFromDigests({ algorithms: ['md5'] }, ['md5'])).toBe(true)
    expect(instantFromDigests({ algorithms: ['md5'] }, ['md5', 'sha1'])).toBe(true)
    expect(instantFromDigests({ algorithms: ['gcid'] }, ['gcid'])).toBe(true)
    expect(instantFromDigests({ algorithms: ['md5', 'sha1'] }, ['md5'])).toBe(false)
    expect(instantFromDigests({ algorithms: ['md5', 'sha1'] }, ['sha1', 'md5'])).toBe(true)
    expect(instantFromDigests({ algorithms: ['md5', 'sha256'] }, ['md5'])).toBe(false)
    expect(instantFromDigests({ algorithms: ['md5'] }, [])).toBe(false)
    expect(instantFromDigests(undefined, ['md5'])).toBe(false)
  })

  it('never tries a target that also asks for evidence from parts of the file', () => {
    expect(instantFromDigests({ algorithms: ['md5', 'partMd5'], partSizeBytes: 10 }, ['md5'])).toBe(false)
    expect(instantFromDigests({ algorithms: ['sha1', 'prefixSha1'] }, ['sha1'])).toBe(false)
  })

  it('[spec: cloud-drives/guangya-md5-reuse] needs the md5 but not the gcid that only confirms the saved file', () => {
    const guangya = { algorithms: ['md5', 'gcid'], confirmOnly: ['gcid'] } as const
    expect(instantFromDigests(guangya, ['md5'])).toBe(true)
    expect(instantFromDigests(guangya, ['md5', 'gcid'])).toBe(true)
    expect(instantFromDigests(guangya, ['gcid'])).toBe(false)
  })
})
