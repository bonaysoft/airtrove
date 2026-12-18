import { createHash } from 'node:crypto'
import { ResourceUnavailableError, StaleWriteError } from '@server/kernel/errors'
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

interface SessionState {
  sealed: string
  token?: { accessToken: string; expiresAt: number }
  pending?: Promise<{ accessToken: string; expiresAt: number }>
}

const sessions = new Map<string, SessionState>()

function sessionState(id: string, sealed: string): SessionState {
  const current = sessions.get(id)
  if (current?.sealed === sealed) return current
  const state = { sealed }
  sessions.set(id, state)
  return state
}

export function isFresh(expiresAt: number, now = Date.now()): boolean {
  return expiresAt - EXPIRY_MARGIN_MS > now
}

export function createRotatingSession(
  deps: SessionDeps,
  secret: string,
  storageId: string,
  sealed: string,
  rotation: TokenRotation,
): StorageSession {
  const state = sessionState(storageId, sealed)
  const token = (validForMs: number) => {
    if (state.token && isFresh(state.token.expiresAt, Date.now() + validForMs)) return state.token
    state.pending ??= refreshRotatingSession(deps, secret, storageId, rotation, state).finally(() => {
      state.pending = undefined
    })
    return state.pending
  }
  return {
    async accessToken() {
      return (await token(0)).accessToken
    },
    invalidate() {
      state.token = undefined
    },
    async lease(validForMs) {
      return { ...(await token(validForMs)) }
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
      await refreshRotatingSession(
        deps,
        secret,
        storage.id,
        rotation,
        sessionState(storage.id, storage.credentialsEncrypted),
      )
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
  state: SessionState,
) {
  const repo = deps.storagesRepo
  if (!repo) throw new ResourceUnavailableError('Storage repository is not configured.')
  const expected = state.sealed
  const generation = createHash('sha256').update(expected).digest('hex')
  const laneKey = `storage-session:${storageId}:${generation}`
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
      if (record.credentialsEncrypted !== expected) throw new StaleWriteError()
      const stored = (await decryptConnectorPayload(secret, record.credentialsEncrypted)) as StorageCredentialsInput
      const tokens = await rotation.rotate(stored, record)
      const sealed = await encryptConnectorPayload(secret, { ...stored, refreshToken: tokens.refreshToken })
      if (!(await repo.saveCredentials(storageId, sealed, expected))) throw new StaleWriteError()
      state.sealed = sealed
      state.token = { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt }
      return state.token
    } finally {
      await deps.leases.release(laneKey, owner, Date.now())
    }
  }
  throw rotation.unauthorized(
    `Another request is still refreshing the ${rotation.provider} session; try again shortly.`,
  )
}
