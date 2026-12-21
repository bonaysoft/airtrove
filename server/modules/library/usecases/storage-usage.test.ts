import { ResourceUnavailableError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { StorageRecord } from '@server/modules/storage'
import type { Deps } from '@server/modules/views/usecases/deps'
import { describe, expect, it, vi } from 'vitest'
import { readStorageSpace, storageUsage } from './storage-usage'

const SECRET = '0123456789abcdef0123456789abcdef'

async function storage(
  id: string,
  kind: StorageRecord['kind'],
  capacityBytes: number | null = null,
): Promise<StorageRecord> {
  return {
    id,
    name: id,
    kind,
    endpoint: 'https://example.test',
    bucket: 'media',
    region: 'auto',
    prefix: null,
    capacityBytes,
    credentialsEncrypted: await encryptConnectorPayload(SECRET, {
      clientId: 'id',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    }),
    options: { forcePathStyle: true },
    isDefault: false,
    isEnabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  }
}

describe('storageUsage', () => {
  it('reports each storage by kind of content, with the quota of drives that have one', async () => {
    const storages = [
      await storage('drive', 'google_drive'),
      await storage('bucket', 's3'),
      await storage('od', 'onedrive'),
    ]
    const deps = {
      storagesRepo: {
        listEnabled: async () => storages,
        getEnabled: async (id: string) => storages.find((entry) => entry.id === id) ?? null,
      },
      storageGateways: {
        google_drive: {
          readQuota: vi.fn(async () => ({
            totalBytes: 5_000,
            usedBytes: 2_100,
            account: { name: 'owner@example.test', tier: 'vip' },
          })),
        },
        s3: {},
        onedrive: { readQuota: vi.fn(async () => Promise.reject(new Error('401'))) },
      },
      libraryVideoItems: {
        usage: async () => ({
          storages: [{ storageId: 'drive', movie: 1_300, series: 600, music: 200, book: 40, unidentified: 20 }],
          library: { movies: 3, series: 1, episodes: 8 },
        }),
      },
    } as unknown as Deps
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(await storageUsage(deps, SECRET)).toEqual({
      storages: [
        {
          storageId: 'drive',
          totalBytes: 5_000,
          usedBytes: 2_100,
          account: { name: 'owner@example.test', tier: 'vip' },
          byKind: { movie: 1_300, series: 600, music: 200, book: 40, unidentified: 20 },
        },
        {
          storageId: 'bucket',
          totalBytes: null,
          usedBytes: null,
          byKind: { movie: 0, series: 0, music: 0, book: 0, unidentified: 0 },
        },
        {
          storageId: 'od',
          totalBytes: null,
          usedBytes: null,
          byKind: { movie: 0, series: 0, music: 0, book: 0, unidentified: 0 },
        },
      ],
      library: { movies: 3, series: 1, episodes: 8 },
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage.quota.failed'))
    warn.mockRestore()
  })

  it('reports configured capacityBytes as totalBytes and sums media bytes as usedBytes for S3 storages', async () => {
    const storages = [
      await storage('s3-capped', 's3', 1_000_000_000_000),
      await storage('s3-empty', 's3', 500_000_000_000),
      await storage('s3-uncapped', 's3', null),
    ]
    const deps = {
      storagesRepo: {
        listEnabled: async () => storages,
        getEnabled: async (id: string) => storages.find((entry) => entry.id === id) ?? null,
      },
      storageGateways: { s3: {} },
      libraryVideoItems: {
        usage: async () => ({
          storages: [
            {
              storageId: 's3-capped',
              movie: 600_000_000_000,
              series: 300_000_000_000,
              music: 5_000_000_000,
              book: 1_000_000_000,
              unidentified: 20_000_000_000,
            },
            { storageId: 's3-uncapped', movie: 100_000_000_000, series: 0, unidentified: 0 },
          ],
          library: { movies: 10, series: 2, episodes: 20 },
        }),
      },
    } as unknown as Deps

    expect(await storageUsage(deps, SECRET)).toEqual({
      storages: [
        {
          storageId: 's3-capped',
          totalBytes: 1_000_000_000_000,
          usedBytes: 926_000_000_000,
          byKind: {
            movie: 600_000_000_000,
            series: 300_000_000_000,
            music: 5_000_000_000,
            book: 1_000_000_000,
            unidentified: 20_000_000_000,
          },
        },
        {
          storageId: 's3-empty',
          totalBytes: 500_000_000_000,
          usedBytes: 0,
          byKind: { movie: 0, series: 0, music: 0, book: 0, unidentified: 0 },
        },
        {
          storageId: 's3-uncapped',
          totalBytes: null,
          usedBytes: null,
          byKind: { movie: 100_000_000_000, series: 0, music: 0, book: 0, unidentified: 0 },
        },
      ],
      library: { movies: 10, series: 2, episodes: 20 },
    })
  })

  it('needs the storages repository', async () => {
    await expect(storageUsage({} as Deps, SECRET)).rejects.toBeInstanceOf(ResourceUnavailableError)
  })
})

describe('readStorageSpace', () => {
  const depsWith = (overrides: object) => overrides as unknown as Parameters<typeof readStorageSpace>[0]

  it('[spec: downloads/tasks/routing/refused-when-storage-full] reads a cloud drive quota as its known space', async () => {
    const drive = await storage('drive', 'google_drive')
    const readQuota = vi.fn(async () => ({ totalBytes: 10_737_418_240, usedBytes: 21_120_799_807 }))
    const deps = depsWith({
      storagesRepo: { getEnabled: async (id: string) => (id === drive.id ? drive : null) },
      storageGateways: { google_drive: { readQuota } },
    })
    expect(await readStorageSpace(deps, SECRET, drive)).toEqual({
      totalBytes: 10_737_418_240,
      usedBytes: 21_120_799_807,
    })
    expect(readQuota).toHaveBeenCalledOnce()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] reports no space when a cloud drive quota is missing, blank-secret, or unreadable', async () => {
    const drive = await storage('drive', 'google_drive')
    const readQuota = vi.fn(async () => null)
    const deps = depsWith({
      storagesRepo: { getEnabled: async () => drive },
      storageGateways: { google_drive: { readQuota } },
    })
    expect(await readStorageSpace(deps, SECRET, drive)).toBeNull()
    expect(readQuota).toHaveBeenCalledOnce()

    readQuota.mockClear()
    expect(await readStorageSpace(deps, '', drive)).toBeNull()
    expect(await readStorageSpace(deps, '   ', drive)).toBeNull()
    expect(readQuota).not.toHaveBeenCalled()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing = depsWith({
      storagesRepo: { getEnabled: async () => drive },
      storageGateways: {
        google_drive: {
          readQuota: vi.fn(async () => {
            throw new Error('quota unavailable')
          }),
        },
      },
    })
    expect(await readStorageSpace(failing, SECRET, drive)).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage.quota.failed'))
    warn.mockRestore()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] reports no space when a cloud drive returns corrupt quota numbers', async () => {
    const drive = await storage('drive', 'google_drive')
    for (const quota of [
      { totalBytes: 0, usedBytes: 0 },
      { totalBytes: -1, usedBytes: 0 },
      { totalBytes: Number.NaN, usedBytes: 0 },
      { totalBytes: Number.POSITIVE_INFINITY, usedBytes: 0 },
      { totalBytes: 100, usedBytes: -1 },
      { totalBytes: 100, usedBytes: Number.NaN },
      { totalBytes: 100, usedBytes: Number.POSITIVE_INFINITY },
    ]) {
      const deps = depsWith({
        storagesRepo: { getEnabled: async () => drive },
        storageGateways: { google_drive: { readQuota: vi.fn(async () => quota) } },
      })
      expect(await readStorageSpace(deps, SECRET, drive)).toBeNull()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] sums every media kind of an S3 storage against its capacity', async () => {
    const bucket = await storage('bucket', 's3', 1_000_000_000_000)
    const empty = await storage('empty', 's3', 500_000_000_000)
    const deps = depsWith({
      libraryVideoItems: {
        usage: async () => ({
          storages: [
            {
              storageId: 'bucket',
              movie: 600_000_000_000,
              series: 300_000_000_000,
              music: 5_000_000_000,
              book: 1_000_000_000,
              unidentified: 20_000_000_000,
            },
          ],
          library: { movies: 10, series: 2, episodes: 20 },
        }),
      },
    })
    expect(await readStorageSpace(deps, SECRET, bucket)).toEqual({
      totalBytes: 1_000_000_000_000,
      usedBytes: 926_000_000_000,
    })
    expect(await readStorageSpace(deps, SECRET, empty)).toEqual({
      totalBytes: 500_000_000_000,
      usedBytes: 0,
    })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] reports no space when S3 capacity or usage is unknown', async () => {
    for (const capacityBytes of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const bucket = await storage('bucket', 's3', capacityBytes)
      const usage = vi.fn(async () => ({ storages: [], library: { movies: 0, series: 0, episodes: 0 } }))
      const deps = depsWith({ libraryVideoItems: { usage } })
      expect(await readStorageSpace(deps, SECRET, bucket)).toBeNull()
      expect(usage).not.toHaveBeenCalled()
    }
    const bucket = await storage('bucket', 's3', 1_000)
    expect(await readStorageSpace(depsWith({}), SECRET, bucket)).toBeNull()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing = depsWith({
      libraryVideoItems: {
        usage: async () => {
          throw new Error('usage unavailable')
        },
      },
    })
    expect(await readStorageSpace(failing, SECRET, bucket)).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('storage.usage.failed'))
    warn.mockRestore()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] reports no space for a storage without a quota reader', async () => {
    const drive = await storage('drive', 'onedrive')
    expect(await readStorageSpace(depsWith({}), SECRET, drive)).toBeNull()
    expect(await readStorageSpace(depsWith({ storageGateways: { onedrive: {} } }), SECRET, drive)).toBeNull()
  })
})
