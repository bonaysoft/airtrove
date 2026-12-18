import type { createDb } from '@server/db/client'
import type { SecretSealer } from '@server/modules/platform'
import { createDriveDeviceAuth } from './gateways/drives/device-auth'
import { storageGateways } from './gateways/storages'
import { createStoredFileAccessCache } from './gateways/stored-file-access-cache'
import { storedFileProxy } from './gateways/stored-file-proxy'
import type { Storage } from './ports'
import { createStoragesRepo } from './repos/storages'

export { createAliyunDriveOAuth } from './gateways/aliyundrive-oauth'
export { createAliyunDriveRelay } from './gateways/aliyundrive-relay'
export { createGoogleDriveOAuth } from './gateways/google-drive-oauth'
export { createOneDriveOAuth } from './gateways/onedrive-oauth'
export { storageGateways } from './gateways/storages'
export { createStoredFileAccessCache } from './gateways/stored-file-access-cache'
export { createStoragesRepo } from './repos/storages'

export function createStorage(db: ReturnType<typeof createDb>, sealer: SecretSealer): Storage {
  return {
    storagesRepo: createStoragesRepo(db),
    driveDeviceAuth: createDriveDeviceAuth(),
    storageGateways,
    storedFileProxy,
    storedFileAccessCache: createStoredFileAccessCache({
      cache: typeof caches === 'undefined' ? undefined : (caches as unknown as { default: Cache }).default,
      sealer,
    }),
  }
}
export { createZpanOAuth } from './gateways/zpan-oauth'
