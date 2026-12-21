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
  >,
  env: Env,
  storage: Pick<StorageRecord, 'id' | 'name' | 'kind' | 'capacityBytes'>,
  releaseBytes: number | null | undefined,
): Promise<void> {
  const space = await readStorageSpace(deps, env.connectorCredentialsSecret?.trim() ?? '', storage)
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
