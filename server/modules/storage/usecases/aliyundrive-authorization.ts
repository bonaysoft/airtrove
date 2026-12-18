import { ResourceUnavailableError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { StorageCredentialsInput } from '@shared/types/storage'
import {
  type AliyunDriveClient,
  type AliyunDriveConnection,
  AliyunDriveGrantError,
  type AliyunDriveOAuth,
  AliyunDriveOAuthError,
  type AliyunDriveRelay,
  type StorageDeps,
  type StorageSession,
} from '../ports'
import { randomToken, unsealTransaction } from './authorization-transaction'
import { createRotatingSession, isFresh, refreshRotatingSessions, type TokenRotation } from './rotating-session'

const AUTHORIZATION_TTL_MS = 10 * 60 * 1000

interface AliyunDriveAuthorizationTransaction {
  purpose: 'aliyundrive-authorization'
  client: AliyunDriveClient
  state: string
  expiresAt: number
}

interface AliyunDriveScanTransaction {
  purpose: 'aliyundrive-scan'
  relay: string
  sid: string
  expiresAt: number
}

// [spec: storages/aliyundrive-authorized]
interface AliyunDriveGrant {
  purpose: 'aliyundrive-grant'
  client: AliyunDriveConnection
  refreshToken: string
  accessToken: string
  expiresAt: number
}

export class AliyunDriveAuthorizationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AliyunDriveAuthorizationError'
  }
}

export async function startAliyunDriveAuthorization(
  deps: Pick<StorageDeps, 'aliyunDriveOAuth'>,
  secret: string,
  input: { client: AliyunDriveClient; redirectUri: string },
  now = Date.now(),
): Promise<{ authorizationUrl: string; transaction: string; expiresAt: number }> {
  const oauth = requireOAuth(deps)
  const state = randomToken()
  const authorizationUrl = oauth.authorizationUrl({
    clientId: input.client.clientId,
    redirectUri: input.redirectUri,
    state,
  })
  const expiresAt = now + AUTHORIZATION_TTL_MS
  const transaction: AliyunDriveAuthorizationTransaction = {
    purpose: 'aliyundrive-authorization',
    client: input.client,
    state,
    expiresAt,
  }
  return { authorizationUrl, transaction: await encryptConnectorPayload(secret, transaction), expiresAt }
}

export async function completeAliyunDriveAuthorization(
  deps: Pick<StorageDeps, 'aliyunDriveOAuth'>,
  secret: string,
  input: {
    transaction: string | undefined
    state: string | undefined
    code: string | undefined
    error: string | undefined
    errorDescription: string | undefined
    redirectUri: string
  },
  now = Date.now(),
): Promise<{ authorization: string; account: string | null }> {
  const oauth = requireOAuth(deps)
  const transaction = input.transaction
    ? await unsealTransaction<AliyunDriveAuthorizationTransaction>(
        secret,
        input.transaction,
        'aliyundrive-authorization',
      )
    : null
  if (!transaction || transaction.expiresAt < now) {
    throw new AliyunDriveAuthorizationError(
      'The Aliyun Drive authorization expired or was started elsewhere; start it again.',
    )
  }
  if (!input.state || input.state !== transaction.state) {
    throw new AliyunDriveAuthorizationError(
      'The Aliyun Drive authorization does not match the one Airtrove started; start it again.',
    )
  }
  if (input.error) {
    throw new AliyunDriveAuthorizationError(
      input.error === 'access_denied'
        ? 'The authorization was declined in Aliyun Drive.'
        : `Aliyun Drive did not authorize Airtrove (${input.error})${input.errorDescription ? `: ${input.errorDescription}` : '.'}`,
    )
  }
  if (!input.code) throw new AliyunDriveAuthorizationError('Aliyun Drive returned no authorization code.')
  let tokens: Awaited<ReturnType<AliyunDriveOAuth['redeemCode']>>
  try {
    tokens = await oauth.redeemCode({ client: transaction.client, code: input.code, redirectUri: input.redirectUri })
  } catch (error) {
    if (error instanceof AliyunDriveOAuthError) throw new AliyunDriveAuthorizationError(error.message, { cause: error })
    throw error
  }
  const grant: AliyunDriveGrant = {
    purpose: 'aliyundrive-grant',
    client: transaction.client,
    refreshToken: tokens.refreshToken,
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
  }
  return { authorization: await encryptConnectorPayload(secret, grant), account: tokens.account }
}

// [spec: storages/aliyundrive-scanned]
export async function startAliyunDriveScan(
  deps: Pick<StorageDeps, 'aliyunDriveRelay'>,
  secret: string,
  input: { relay: string },
  now = Date.now(),
): Promise<{ qrCodeUrl: string; scan: string; expiresAt: number }> {
  const relay = input.relay.trim().replace(/\/+$/u, '')
  let started: Awaited<ReturnType<AliyunDriveRelay['startScan']>>
  try {
    started = await requireRelay(deps).startScan(relay)
  } catch (error) {
    if (error instanceof AliyunDriveOAuthError) throw new AliyunDriveAuthorizationError(error.message, { cause: error })
    throw error
  }
  const expiresAt = now + AUTHORIZATION_TTL_MS
  const transaction: AliyunDriveScanTransaction = { purpose: 'aliyundrive-scan', relay, sid: started.sid, expiresAt }
  return { qrCodeUrl: started.qrCodeUrl, scan: await encryptConnectorPayload(secret, transaction), expiresAt }
}

export async function pollAliyunDriveScan(
  deps: Pick<StorageDeps, 'aliyunDriveRelay'>,
  secret: string,
  scan: string,
  now = Date.now(),
): Promise<
  { status: 'waiting' | 'scanned' } | { status: 'authorized'; authorization: string; account: string | null }
> {
  const relay = requireRelay(deps)
  const transaction = await unsealTransaction<AliyunDriveScanTransaction>(secret, scan, 'aliyundrive-scan')
  if (!transaction || transaction.expiresAt < now) throw expiredScan()
  try {
    const status = await relay.scanStatus(transaction.sid)
    if (status === 'expired') throw expiredScan()
    if (status !== 'confirmed') return { status }
    const tokens = await relay.redeemScan({ relay: transaction.relay, sid: transaction.sid })
    const grant: AliyunDriveGrant = {
      purpose: 'aliyundrive-grant',
      client: { relay: transaction.relay },
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
    }
    return {
      status: 'authorized',
      authorization: await encryptConnectorPayload(secret, grant),
      account: tokens.account,
    }
  } catch (error) {
    if (error instanceof AliyunDriveOAuthError) throw new AliyunDriveAuthorizationError(error.message, { cause: error })
    throw error
  }
}

export async function redeemAliyunDriveGrant(secret: string, authorization: string): Promise<StorageCredentialsInput> {
  const grant = await unsealGrant(secret, authorization)
  return grantCredentials(grant)
}

export async function openAliyunDriveDraftSession(
  secret: string,
  authorization: string,
  now = Date.now(),
): Promise<{ credentials: StorageCredentialsInput; session: StorageSession }> {
  const grant = await unsealGrant(secret, authorization, now)
  return {
    credentials: grantCredentials(grant),
    session: {
      async accessToken() {
        if (!isFresh(grant.expiresAt)) throw expiredGrant()
        return grant.accessToken
      },
      invalidate() {},
    },
  }
}

export function createAliyunDriveSession(
  deps: Pick<StorageDeps, 'aliyunDriveOAuth' | 'aliyunDriveRelay' | 'storagesRepo' | 'leases'>,
  secret: string,
  storageId: string,
  credentials: StorageCredentialsInput,
): StorageSession {
  return createRotatingSession(deps, secret, storageId, credentials, aliyunDriveRotation(deps))
}

export async function refreshAliyunDriveSessions(
  deps: Pick<StorageDeps, 'aliyunDriveOAuth' | 'aliyunDriveRelay' | 'storagesRepo' | 'leases'>,
  secret: string,
): Promise<void> {
  if (!deps.aliyunDriveOAuth && !deps.aliyunDriveRelay) return
  await refreshRotatingSessions(deps, secret, 'aliyundrive', aliyunDriveRotation(deps))
}

function aliyunDriveRotation(deps: Pick<StorageDeps, 'aliyunDriveOAuth' | 'aliyunDriveRelay'>): TokenRotation {
  return {
    provider: 'Aliyun Drive',
    unauthorized: (message) => new AliyunDriveAuthorizationError(message),
    async rotate({ clientId, clientSecret, relay, refreshToken }) {
      try {
        if (refreshToken && relay) return await requireRelay(deps).refresh({ relay, refreshToken })
        if (refreshToken && clientId && clientSecret) {
          return await requireOAuth(deps).refresh({ client: { clientId, clientSecret }, refreshToken })
        }
      } catch (error) {
        if (error instanceof AliyunDriveGrantError) {
          throw new AliyunDriveAuthorizationError(
            'Aliyun Drive no longer accepts Airtrove’s authorization; authorize the storage again in Admin › Storages.',
            { cause: error },
          )
        }
        throw error
      }
      throw new AliyunDriveAuthorizationError(
        'The Aliyun Drive storage is not authorized; authorize it again in Admin › Storages.',
      )
    },
  }
}

async function unsealGrant(secret: string, authorization: string, now = Date.now()): Promise<AliyunDriveGrant> {
  const grant = await unsealTransaction<AliyunDriveGrant>(secret, authorization, 'aliyundrive-grant')
  if (!grant) throw new AliyunDriveAuthorizationError('Authorize Airtrove in Aliyun Drive before saving the storage.')
  if (grant.expiresAt < now) throw expiredGrant()
  return grant
}

function grantCredentials(grant: AliyunDriveGrant): StorageCredentialsInput {
  if ('relay' in grant.client) return { relay: grant.client.relay, refreshToken: grant.refreshToken }
  return { clientId: grant.client.clientId, clientSecret: grant.client.clientSecret, refreshToken: grant.refreshToken }
}

function expiredScan(): AliyunDriveAuthorizationError {
  return new AliyunDriveAuthorizationError('The code to scan expired; show a new one.')
}

function requireRelay(deps: Pick<StorageDeps, 'aliyunDriveRelay'>): AliyunDriveRelay {
  if (!deps.aliyunDriveRelay) throw new ResourceUnavailableError('Aliyun Drive online API sign-in is not configured.')
  return deps.aliyunDriveRelay
}

function expiredGrant(): AliyunDriveAuthorizationError {
  return new AliyunDriveAuthorizationError('The Aliyun Drive authorization expired; authorize the storage again.')
}

function requireOAuth(deps: Pick<StorageDeps, 'aliyunDriveOAuth'>): AliyunDriveOAuth {
  if (!deps.aliyunDriveOAuth) throw new ResourceUnavailableError('Aliyun Drive sign-in is not configured.')
  return deps.aliyunDriveOAuth
}
