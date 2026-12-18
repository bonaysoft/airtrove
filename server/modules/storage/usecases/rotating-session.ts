import { ResourceUnavailableError } from '@server/kernel/errors'
import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform'
import type { StorageCredentialsInput } from '@shared/types/storage'
import type { StorageDeps, StorageRecord, StorageSession } from '../ports'

const EXPIRY_MARGIN_MS = 60 * 1000
const REFRESH_LEASE_MS = 30 * 1000
const REFRESH_WAIT_MS = 250
const REFRESH_ATTEMPTS = 40

export interface RotatedTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

export interface TokenRotation {
  provider: string
  rotate(stored: StorageCredentialsInput, record: StorageRecord): Promise<RotatedTokens>
  unauthorized(message: string): Error
}

type SessionDeps = Pick<StorageDeps, 'storagesRepo' | 'leases'>

const cachedAccessTokens = new Map<string, { accessToken: string; expiresAt: number }>()
const pendingRefreshes = new Map<string, Promise<string>>()

export function isFresh(expiresAt: number, now = Date.now()): boolean {
  return expiresAt - EXPIRY_MARGIN_MS > now
}

export function createRotatingSession(
  deps: SessionDeps,
  secret: string,
  storageId: string,
  credentials: StorageCredentialsInput,
  rotation: TokenRotation,
): StorageSession {
  const key = cacheKey(storageId, credentials.clientId)
  const refresh = () => {
    let pending = pendingRefreshes.get(key)
    if (!pending) {
      pending = refreshRotatingSession(deps, secret, storageId, rotation).finally(() => pendingRefreshes.delete(key))
      pendingRefreshes.set(key, pending)
    }
    return pending
  }
  return {
    async accessToken() {
      const cached = cachedAccessTokens.get(key)
      if (cached && isFresh(cached.expiresAt)) return cached.accessToken
      return refresh()
    },
    invalidate() {
      cachedAccessTokens.delete(key)
    },
    async lease(validForMs) {
      const cached = cachedAccessTokens.get(key)
      if (cached && isFresh(cached.expiresAt, Date.now() + validForMs)) return { ...cached }
      const accessToken = await refresh()
      const refreshed = cachedAccessTokens.get(key)
      return { accessToken, expiresAt: refreshed?.accessToken === accessToken ? refreshed.expiresAt : Date.now() }
    },
  }
}

export async function refreshRotatingSessions(
  deps: SessionDeps,
  secret: string,
  kind: StorageRecord['kind'],
  rotation: TokenRotation,
): Promise<void> {
  if (!deps.storagesRepo) return
  const storages = (await deps.storagesRepo.listEnabled()).filter((record) => record.kind === kind)
  for (const storage of storages) {
    try {
      await refreshRotatingSession(deps, secret, storage.id, rotation)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: `storage.${kind}.refresh.failed`,
          storageId: storage.id,
          errorClass: error instanceof Error ? error.name : 'UnknownError',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }
}

async function refreshRotatingSession(
  deps: SessionDeps,
  secret: string,
  storageId: string,
  rotation: TokenRotation,
): Promise<string> {
  const repo = deps.storagesRepo
  if (!repo) throw new ResourceUnavailableError('Storage repository is not configured.')
  const laneKey = `storage-session:${storageId}`
  for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt += 1) {
    const owner = crypto.randomUUID()
    const startedAt = Date.now()
    if (!(await deps.leases.acquire(laneKey, owner, startedAt, startedAt + REFRESH_LEASE_MS))) {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS))
      continue
    }
    try {
      const record = await repo.get(storageId)
      if (!record) throw rotation.unauthorized(`The ${rotation.provider} storage no longer exists.`)
      const stored = (await decryptConnectorPayload(secret, record.credentialsEncrypted)) as StorageCredentialsInput
      const tokens = await rotation.rotate(stored, record)
      await repo.saveCredentials(
        storageId,
        await encryptConnectorPayload(secret, { ...stored, refreshToken: tokens.refreshToken }),
      )
      cachedAccessTokens.set(cacheKey(storageId, stored.clientId), {
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
      })
      return tokens.accessToken
    } finally {
      await deps.leases.release(laneKey, owner, Date.now())
    }
  }
  throw rotation.unauthorized(
    `Another request is still refreshing the ${rotation.provider} session; try again shortly.`,
  )
}

function cacheKey(storageId: string, clientId: string | undefined): string {
  return `${storageId}\u0000${clientId ?? ''}`
}
