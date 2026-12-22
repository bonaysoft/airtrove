import type { Env } from '@server/env'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { StorageRecord } from '@server/modules/storage'
import { describe, expect, it, vi } from 'vitest'
import { StorageFullError } from '../ports'
import { assertStorageHasRoom, pickTargetStorage, STORAGE_SPACE_WAIT_MS } from './storage-routing'

function makeStorage(id: string, isDefault = false, isEnabled = true): StorageRecord {
  return {
    id,
    name: id,
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'auto',
    prefix: null,
    capacityBytes: null,
    credentialsEncrypted: 'sealed',
    options: { forcePathStyle: true },
    isDefault,
    isEnabled,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  }
}

function makeDeps(records: StorageRecord[]) {
  const byId = new Map(records.map((record) => [record.id, record]))
  return {
    storagesRepo: {
      getEnabled: async (id: string) => {
        const found = byId.get(id)
        return found?.isEnabled ? found : null
      },
      getDefault: async () => records.find((record) => record.isDefault && record.isEnabled) ?? null,
    },
  } as unknown as Parameters<typeof pickTargetStorage>[0]
}

function makeEnv(storageRouting: Env['settings']['storageRouting'] = {}): Env {
  return { settings: { storageRouting } } as unknown as Env
}

describe('pickTargetStorage', () => {
  const defaultStorage = makeStorage('storage-default', true, true)
  const musicStorage = makeStorage('storage-music', false, true)
  const disabledStorage = makeStorage('storage-disabled', false, false)
  const deps = makeDeps([defaultStorage, musicStorage, disabledStorage])

  it('prefers explicit storageId over routing and default', async () => {
    const picked = await pickTargetStorage(deps, makeEnv({ movie: defaultStorage.id }), 'movie', musicStorage.id)
    expect(picked?.id).toBe(musicStorage.id)
  })

  it('routes to the storage configured for the media kind', async () => {
    const picked = await pickTargetStorage(deps, makeEnv({ music: musicStorage.id }), 'music')
    expect(picked?.id).toBe(musicStorage.id)
  })

  it('falls back to the default storage when kind is unrouted or target is disabled', async () => {
    expect((await pickTargetStorage(deps, makeEnv({ music: musicStorage.id }), 'movie'))?.id).toBe(defaultStorage.id)
    expect((await pickTargetStorage(deps, makeEnv({ ebook: disabledStorage.id }), 'ebook'))?.id).toBe(defaultStorage.id)
    expect((await pickTargetStorage(deps, makeEnv({ audiobook: 'missing-id' }), 'audiobook'))?.id).toBe(
      defaultStorage.id,
    )
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('assertStorageHasRoom', () => {
  const SECRET = '0123456789abcdef0123456789abcdef'
  type RoomDeps = Parameters<typeof assertStorageHasRoom>[0]

  function roomEnv(secret = SECRET): Env {
    return { connectorCredentialsSecret: secret, settings: { storageRouting: {} } } as unknown as Env
  }

  async function driveStorage(patch: Partial<StorageRecord> = {}): Promise<StorageRecord> {
    return {
      ...makeStorage('storage-full'),
      name: 'Quark',
      kind: 'google_drive',
      capacityBytes: null,
      credentialsEncrypted: await encryptConnectorPayload(SECRET, {
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'refresh',
      }),
      ...patch,
    }
  }

  function driveDeps(
    storage: StorageRecord,
    readQuota: () => Promise<{ totalBytes: number; usedBytes: number } | null>,
  ) {
    return {
      storagesRepo: { getEnabled: async (id: string) => (id === storage.id ? storage : null) },
      storageGateways: { google_drive: { readQuota: vi.fn(readQuota) } },
    } as unknown as RoomDeps
  }

  function s3Deps(storage: StorageRecord, usedBytes: number) {
    return {
      libraryVideoItems: {
        usage: async () => ({
          storages: [{ storageId: storage.id, movie: usedBytes, series: 0, music: 0, book: 0, unidentified: 0 }],
          library: { movies: 0, series: 0, episodes: 0 },
        }),
      },
    } as unknown as RoomDeps
  }

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses a drive already over capacity and names it', async () => {
    const storage = await driveStorage()
    const deps = driveDeps(storage, async () => ({ totalBytes: 10_737_418_240, usedBytes: 21_120_799_807 }))
    const error = await assertStorageHasRoom(deps, roomEnv(), storage, 3_573_558_811).catch((caught) => caught)
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({
      name: 'StorageFullError',
      message: 'Storage "Quark" is full.',
      storageName: 'Quark',
      usedBytes: 21_120_799_807,
      totalBytes: 10_737_418_240,
      releaseBytes: 3_573_558_811,
    })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses a release that exceeds the remaining room', async () => {
    const storage = await driveStorage()
    const deps = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 8_000 }))
    const error = await assertStorageHasRoom(deps, roomEnv(), storage, 2_001).catch((caught) => caught)
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({
      message: 'Storage "Quark" does not have enough free space for this download.',
      storageName: 'Quark',
      usedBytes: 8_000,
      totalBytes: 10_000,
      releaseBytes: 2_001,
    })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] falls back to the storage id when it has no name', async () => {
    const storage = await driveStorage({ name: '' })
    const deps = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 10_000 }))
    await expect(assertStorageHasRoom(deps, roomEnv(), storage, null)).rejects.toMatchObject({
      storageName: 'storage-full',
      message: 'Storage "storage-full" is full.',
      releaseBytes: null,
    })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] treats a non-positive or missing release size as unknown', async () => {
    const storage = await driveStorage()
    const full = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 10_000 }))
    for (const releaseBytes of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(assertStorageHasRoom(full, roomEnv(), storage, releaseBytes)).rejects.toMatchObject({
        releaseBytes: null,
      })
    }
    const roomy = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 9_999 }))
    await expect(assertStorageHasRoom(roomy, roomEnv(), storage, null)).resolves.toBeUndefined()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] allows a download with room, an exact fit, or unknown capacity', async () => {
    const storage = await driveStorage()
    const roomy = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 2_000 }))
    await expect(assertStorageHasRoom(roomy, roomEnv(), storage, 3_000)).resolves.toBeUndefined()
    const exact = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 8_000 }))
    await expect(assertStorageHasRoom(exact, roomEnv(), storage, 2_000)).resolves.toBeUndefined()

    const missing = driveDeps(storage, async () => null)
    await expect(assertStorageHasRoom(missing, roomEnv(), storage, 3_000)).resolves.toBeUndefined()

    const blankSecret = driveDeps(storage, async () => ({ totalBytes: 10_000, usedBytes: 10_000 }))
    await expect(assertStorageHasRoom(blankSecret, roomEnv(''), storage, 3_000)).resolves.toBeUndefined()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing = driveDeps(storage, async () => {
      throw new Error('quota unavailable')
    })
    await expect(assertStorageHasRoom(failing, roomEnv(), storage, 3_000)).resolves.toBeUndefined()
    warn.mockRestore()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] a drive that never answers holds the check for eight seconds', async () => {
    vi.useFakeTimers()
    try {
      const storage = await driveStorage()
      const deps = driveDeps(storage, () => new Promise(() => {}))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let resolved = false
      const check = assertStorageHasRoom(deps, roomEnv(), storage, 3_000)
      check.then(
        () => {
          resolved = true
        },
        () => {
          resolved = true
        },
      )
      await vi.advanceTimersByTimeAsync(7_999)
      expect(resolved).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(resolved).toBe(true)
      await expect(check).resolves.toBeUndefined()
      expect(STORAGE_SPACE_WAIT_MS).toBe(8_000)
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: 'storage.quota.slow', storageId: storage.id, waitedMs: 8_000 },
      ])
      warn.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] a full drive that answers just in time is refused', async () => {
    vi.useFakeTimers()
    try {
      const storage = await driveStorage()
      const quota = deferred<{ totalBytes: number; usedBytes: number }>()
      const defer = vi.fn()
      const deps = { ...driveDeps(storage, () => quota.promise), defer }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const check = assertStorageHasRoom(deps, roomEnv(), storage, 3_000).catch((caught) => caught)
      await vi.advanceTimersByTimeAsync(7_999)
      quota.resolve({ totalBytes: 10_000, usedBytes: 10_000 })
      const error = await check
      expect(error).toBeInstanceOf(StorageFullError)
      expect(error).toMatchObject({ storageName: 'Quark' })
      expect(defer).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] a drive with room that answers just in time passes', async () => {
    vi.useFakeTimers()
    try {
      const storage = await driveStorage()
      const quota = deferred<{ totalBytes: number; usedBytes: number }>()
      const defer = vi.fn()
      const deps = { ...driveDeps(storage, () => quota.promise), defer }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const check = assertStorageHasRoom(deps, roomEnv(), storage, 3_000)
      await vi.advanceTimersByTimeAsync(7_999)
      quota.resolve({ totalBytes: 10_000, usedBytes: 2_000 })
      await expect(check).resolves.toBeUndefined()
      expect(defer).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] a slow read is finished in the background', async () => {
    vi.useFakeTimers()
    try {
      const storage = await driveStorage()
      const quota = deferred<{ totalBytes: number; usedBytes: number } | null>()
      const seen = deferred<void>()
      const readQuota = vi.fn(() => {
        seen.resolve()
        return quota.promise
      })
      const deferredWork: Array<() => Promise<void>> = []
      const deps = { ...driveDeps(storage, readQuota), defer: (work: () => Promise<void>) => deferredWork.push(work) }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const check = assertStorageHasRoom(deps, roomEnv(), storage, 3_000)
      await seen.promise
      await vi.advanceTimersByTimeAsync(8_000)
      await expect(check).resolves.toBeUndefined()
      expect(deferredWork).toHaveLength(1)
      let finished = false
      const work = deferredWork[0]!().then(() => {
        finished = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(finished).toBe(false)
      quota.resolve({ totalBytes: 10_000, usedBytes: 10_000 })
      await work
      expect(finished).toBe(true)
      expect(readQuota).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledTimes(1)
      warn.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] a slow read that later fails is harmless', async () => {
    vi.useFakeTimers()
    try {
      const storage = await driveStorage()
      const quota = deferred<{ totalBytes: number; usedBytes: number } | null>()
      const seen = deferred<void>()
      const deferredWork: Array<() => Promise<void>> = []
      const deps = {
        ...driveDeps(storage, () => {
          seen.resolve()
          return quota.promise
        }),
        defer: (work: () => Promise<void>) => deferredWork.push(work),
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const check = assertStorageHasRoom(deps, roomEnv(), storage, 3_000)
      await seen.promise
      await vi.advanceTimersByTimeAsync(8_000)
      await expect(check).resolves.toBeUndefined()
      expect(deferredWork).toHaveLength(1)
      const work = deferredWork[0]!()
      quota.reject(new Error('quota unavailable'))
      await expect(work).resolves.toBeUndefined()
      await Promise.resolve()

      const noDefer = driveDeps(storage, () => new Promise(() => {}))
      const pending = assertStorageHasRoom(noDefer, roomEnv(), storage, 3_000)
      await vi.advanceTimersByTimeAsync(8_000)
      await expect(pending).resolves.toBeUndefined()
      warn.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] checks an S3 storage against its filed bytes and allows unknown capacity', async () => {
    const capped = { ...makeStorage('bucket'), kind: 's3' as const, capacityBytes: 10_000 }
    await expect(assertStorageHasRoom(s3Deps(capped, 8_000), roomEnv(), capped, 2_001)).rejects.toBeInstanceOf(
      StorageFullError,
    )
    await expect(assertStorageHasRoom(s3Deps(capped, 8_000), roomEnv(), capped, 2_000)).resolves.toBeUndefined()
    await expect(assertStorageHasRoom(s3Deps(capped, 2_000), roomEnv(), capped, 3_000)).resolves.toBeUndefined()

    const uncapped = { ...makeStorage('bucket'), kind: 's3' as const, capacityBytes: null }
    await expect(assertStorageHasRoom(s3Deps(uncapped, 9_000), roomEnv(), uncapped, 3_000)).resolves.toBeUndefined()
  })
})
