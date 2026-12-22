import type { Env } from '@server/env'
import { readStorageSpace } from '@server/modules/library'
import type { StorageRecord } from '@server/modules/storage'
import type { StorageDirectoryKey } from '@shared/types/storage'
import { normalizeReleaseBytes, storageExceedsCapacity } from '../domain/storage-capacity'
import { StorageFullError } from '../ports'
import type { Deps } from './deps'

export async function pickTargetStorage(
  deps: Pick<Deps, 'storagesRepo'>,
  env: Env,
  resourceType: StorageDirectoryKey | null,
  explicitStorageId?: string,
): Promise<StorageRecord | null> {
  const repo = deps.storagesRepo
  if (!repo) return null
  if (explicitStorageId) return repo.getEnabled(explicitStorageId)
  const routedId = resourceType ? env.settings?.storageRouting?.[resourceType] : undefined
  if (routedId) {
    const routed = await repo.getEnabled(routedId)
    if (routed) return routed
  }
  return repo.getDefault()
}

export const STORAGE_SPACE_WAIT_MS = 8_000

export async function assertStorageHasRoom(
  deps: Pick<
    Deps,
    | 'storagesRepo'
    | 'storageGateways'
    | 'leases'
    | 'siteSettings'
    | 'libraryVideoItems'
    | 'zpanOAuth'
    | 'googleDriveOAuth'
    | 'oneDriveOAuth'
    | 'aliyunDriveOAuth'
    | 'aliyunDriveRelay'
    | 'cookieCloud'
    | 'defer'
  >,
  env: Env,
  storage: Pick<StorageRecord, 'id' | 'name' | 'kind' | 'capacityBytes'>,
  releaseBytes: number | null | undefined,
): Promise<void> {
  const read = readStorageSpace(deps, env.connectorCredentialsSecret?.trim() ?? '', storage)
  const space = await spaceWithinBound(deps, storage.id, read)
  const needed = normalizeReleaseBytes(releaseBytes)
  if (space && storageExceedsCapacity(space, needed)) {
    throw new StorageFullError({
      storageName: storage.name || storage.id,
      usedBytes: space.usedBytes,
      totalBytes: space.totalBytes,
      releaseBytes: needed,
    })
  }
}

async function spaceWithinBound(
  deps: Pick<Deps, 'defer'>,
  storageId: string,
  read: ReturnType<typeof readStorageSpace>,
): Promise<Awaited<ReturnType<typeof readStorageSpace>>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const slow = new Promise<'slow'>((resolve) => {
      timer = setTimeout(() => resolve('slow'), STORAGE_SPACE_WAIT_MS)
    })
    const result = await Promise.race([read, slow])
    if (result !== 'slow') return result
  } finally {
    clearTimeout(timer)
  }
  console.warn(JSON.stringify({ event: 'storage.quota.slow', storageId, waitedMs: STORAGE_SPACE_WAIT_MS }))
  deps.defer?.(async () => {
    await read
  })
  return null
}
