import { ResourceConflictError, ResourceUpstreamError } from '@server/kernel/errors'
import { ConnectorCredentialsUnreadableError } from '@server/modules/platform'
import type { StorageKind } from '@shared/types/storage'
import type { StorageDeps } from '../ports'
import { AliyunDriveAuthorizationError } from './aliyundrive-authorization'
import { storageConfigOf } from './storages'
import { ZpanAuthorizationError } from './zpan-authorization'

export interface StoredFileRemoval {
  storageId: string
  objectKey: string
  sizeBytes: number
}

export async function removeStoredFile(
  deps: StorageDeps,
  credentialsSecret: string,
  input: StoredFileRemoval,
): Promise<void> {
  const record = deps.storagesRepo ? await deps.storagesRepo.getEnabled(input.storageId) : null
  if (!record) {
    throw new ResourceConflictError(
      'The storage is disabled or no longer connected, so its stored file cannot be deleted.',
    )
  }
  const gateway = deps.storageGateways?.[record.kind]
  if (!gateway?.removeFile) {
    throw new ResourceConflictError(`A ${record.kind} storage cannot delete a single file.`)
  }
  assertSingleObjectKey(input.objectKey)
  try {
    const config = await storageConfigOf(deps, credentialsSecret, record)
    await gateway.removeFile(config, { objectKey: input.objectKey, sizeBytes: input.sizeBytes })
    const remaining = await gateway.locateUpload(config, input.objectKey)
    if (remaining !== null) {
      throw new ResourceConflictError(
        'The storage still holds a file at this path that is not the one the library recorded. Scan the storage first.',
      )
    }
  } catch (error) {
    throw removalFailure(record.kind, error)
  }
}

function assertSingleObjectKey(key: string): void {
  if (!key.trim() || key.endsWith('/')) {
    throw new ResourceConflictError('The stored object key does not name one file.')
  }
  if (key.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new ResourceConflictError('The stored object key does not name one file.')
  }
}

function removalFailure(kind: StorageKind, error: unknown): Error {
  if (error instanceof ResourceConflictError) return error
  if (error instanceof ZpanAuthorizationError || error instanceof AliyunDriveAuthorizationError) return error
  if (error instanceof ResourceUpstreamError) return error
  if (error instanceof ConnectorCredentialsUnreadableError) {
    return new ResourceConflictError(
      "The storage's saved credentials can no longer be read. Enter the storage's credentials again.",
      { cause: error },
    )
  }
  const status =
    typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
      ? error.status
      : null
  const reason = status !== null ? `HTTP ${status}` : 'an unexpected error'
  return new ResourceUpstreamError(
    `The ${kind} storage failed to delete the file (${reason}). Check that the storage is connected and its credentials allow deleting files.`,
    { cause: error },
  )
}
