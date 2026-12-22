import { ResourceConflictError, ResourceUpstreamError } from '@server/kernel/errors'
import { ConnectorCredentialsUnreadableError } from '@server/modules/platform'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig, StorageDeps, StorageGateway, StorageRecord } from '../ports'

vi.mock('./storages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./storages')>()
  return { ...actual, storageConfigOf: vi.fn() }
})

import { removeStoredFile } from './remove-stored-file'
import { storageConfigOf } from './storages'

const record = { id: 'st1', kind: 's3', bucket: 'media' } as StorageRecord
const config = {
  kind: 's3',
  endpoint: 'https://s3.example.test',
  bucket: 'media',
  region: 'auto',
  prefix: null,
  credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
  options: { forcePathStyle: true },
} as StorageConfig
const removal = { storageId: 'st1', objectKey: 'library/Movies/F.mkv', sizeBytes: 6 }

function setup(gatewayOverrides: Partial<StorageGateway> = {}) {
  const removeFile = vi.fn(async () => undefined)
  const locateUpload = vi.fn(async (): Promise<string | null> => null)
  const getEnabled = vi.fn(async () => record)
  const deps = {
    storagesRepo: { getEnabled },
    storageGateways: { s3: { removeFile, locateUpload, ...gatewayOverrides } },
  } as unknown as StorageDeps
  return { deps, removeFile, locateUpload, getEnabled }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(storageConfigOf).mockResolvedValue(config)
})

describe('removing one stored file', () => {
  it('A12 refuses corrupt keys before any provider call, wraps provider failures and refuses a file that is still there', async () => {
    for (const objectKey of ['', '/', 'library/Movies/', 'library/../x.mkv', './x.mkv']) {
      const t = setup()
      await expect(removeStoredFile(t.deps, 'secret', { ...removal, objectKey })).rejects.toBeInstanceOf(
        ResourceConflictError,
      )
      expect(storageConfigOf).not.toHaveBeenCalled()
      expect(t.removeFile).not.toHaveBeenCalled()
      expect(t.locateUpload).not.toHaveBeenCalled()
    }

    const incapable = setup({ removeFile: undefined })
    await expect(removeStoredFile(incapable.deps, 'secret', removal)).rejects.toBeInstanceOf(ResourceConflictError)
    expect(storageConfigOf).not.toHaveBeenCalled()
    expect(incapable.removeFile).not.toHaveBeenCalled()
    expect(incapable.locateUpload).not.toHaveBeenCalled()

    const refused = setup()
    refused.removeFile.mockRejectedValueOnce(new Error('provider down'))
    await expect(removeStoredFile(refused.deps, 'secret', removal)).rejects.toBeInstanceOf(ResourceUpstreamError)
    expect(refused.locateUpload).not.toHaveBeenCalled()

    const lookupFailed = setup()
    lookupFailed.locateUpload.mockRejectedValueOnce(new Error('lookup down'))
    await expect(removeStoredFile(lookupFailed.deps, 'secret', removal)).rejects.toBeInstanceOf(ResourceUpstreamError)
    expect(lookupFailed.removeFile).toHaveBeenCalledWith(config, {
      objectKey: removal.objectKey,
      sizeBytes: removal.sizeBytes,
    })

    const stillThere = setup()
    stillThere.locateUpload.mockResolvedValueOnce(removal.objectKey)
    await expect(removeStoredFile(stillThere.deps, 'secret', removal)).rejects.toBeInstanceOf(ResourceConflictError)
    expect(stillThere.removeFile).toHaveBeenCalledWith(config, {
      objectKey: removal.objectKey,
      sizeBytes: removal.sizeBytes,
    })
    expect(stillThere.locateUpload).toHaveBeenCalledWith(config, removal.objectKey)
  })

  it('A17 reports a config failure and unreadable saved credentials', async () => {
    const failedConfig = setup()
    vi.mocked(storageConfigOf).mockRejectedValueOnce(new Error('token renewal failed'))
    await expect(removeStoredFile(failedConfig.deps, 'secret', removal)).rejects.toBeInstanceOf(ResourceUpstreamError)
    expect(failedConfig.removeFile).not.toHaveBeenCalled()
    expect(failedConfig.locateUpload).not.toHaveBeenCalled()

    const unreadable = setup()
    vi.mocked(storageConfigOf).mockRejectedValueOnce(new ConnectorCredentialsUnreadableError())
    await expect(removeStoredFile(unreadable.deps, 'secret', removal)).rejects.toBeInstanceOf(ResourceConflictError)
    expect(unreadable.removeFile).not.toHaveBeenCalled()
    expect(unreadable.locateUpload).not.toHaveBeenCalled()
  })
})
