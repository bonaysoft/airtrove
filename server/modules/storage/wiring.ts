import type { createDb } from '@server/db/client'
import type { SecretSealer } from '@server/modules/platform'
import { relayFrom } from './gateways/drive-relay'
import { cookieCloudClient } from './gateways/drives/cookie-cloud'
import { requestOverSocket } from './gateways/socket-request'
import { storageGateways } from './gateways/storages'
import { createStoredFileAccessCache } from './gateways/stored-file-access-cache'
import { createStoredFileProxy } from './gateways/stored-file-proxy'
import type { Storage } from './ports'
import { createStoragesRepo } from './repos/storages'

export { createAliyunDriveOAuth } from './gateways/aliyundrive-oauth'
export { createAliyunDriveRelay } from './gateways/aliyundrive-relay'
export { cookieCloudClient, createCookieCloudClient } from './gateways/drives/cookie-cloud'
export { createGoogleDriveOAuth } from './gateways/google-drive-oauth'
export { createOneDriveOAuth } from './gateways/onedrive-oauth'
export { storageGateways } from './gateways/storages'
export { createStoredFileAccessCache } from './gateways/stored-file-access-cache'
export { createStoragesRepo } from './repos/storages'

export function createStorage(
  db: ReturnType<typeof createDb>,
  sealer: SecretSealer,
  driveRelay: DurableObjectNamespace,
): Storage {
  return {
    storagesRepo: createStoragesRepo(db),
    storageGateways,
    driveRelay: relayFrom(driveRelay),
    storedFileProxy: createStoredFileProxy(undefined, requestOverSocket, relayFrom(driveRelay)),
    storedFileAccessCache: createStoredFileAccessCache({
      cache: typeof caches === 'undefined' ? undefined : (caches as unknown as { default: Cache }).default,
      sealer,
    }),
    cookieCloud: cookieCloudClient,
    secretSealer: sealer,
  }
}
export { createZpanOAuth } from './gateways/zpan-oauth'
