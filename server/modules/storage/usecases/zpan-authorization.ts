import { ResourceUnavailableError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { StorageCredentialsInput } from '@shared/types/storage'
import type { StorageDeps } from '../ports'
import { type StorageSession, ZpanGrantError, type ZpanOAuth, type ZpanOAuthClient } from '../ports'
import { randomToken, s256CodeChallenge, unsealTransaction } from './authorization-transaction'
import { createRotatingSession, isFresh, refreshRotatingSessions, type TokenRotation } from './rotating-session'

const AUTHORIZATION_TTL_MS = 10 * 60 * 1000
const GRANT_TTL_MS = 60 * 60 * 1000

interface ZpanAuthorizationTransaction {
  purpose: 'zpan-authorization'
  endpoint: string
  client: ZpanOAuthClient
  state: string
  codeVerifier: string
  expiresAt: number
}

interface ZpanGrant {
  purpose: 'zpan-grant'
  endpoint: string
  client: ZpanOAuthClient
  refreshToken: string
  expiresAt: number
}

export class ZpanAuthorizationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ZpanAuthorizationError'
  }
}

export function zpanOrigin(endpoint: string): string {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    throw new ZpanAuthorizationError('The ZPan address must be a URL, such as https://drive.zpan.space.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ZpanAuthorizationError('The ZPan address must be an http or https URL.')
  }
  return url.origin
}

export async function startZpanAuthorization(
  deps: Pick<StorageDeps, 'zpanOAuth'>,
  secret: string,
  input: { endpoint: string; redirectUri: string },
  now = Date.now(),
): Promise<{ authorizationUrl: string; transaction: string; expiresAt: number }> {
  const oauth = requireZpanOAuth(deps)
  const endpoint = zpanOrigin(input.endpoint)
  const client = await oauth.register(endpoint, input.redirectUri)
  const state = randomToken()
  const codeVerifier = randomToken()
  const authorizationUrl = await oauth.authorizationUrl(endpoint, {
    client,
    redirectUri: input.redirectUri,
    state,
    codeChallenge: await s256CodeChallenge(codeVerifier),
  })
  const expiresAt = now + AUTHORIZATION_TTL_MS
  const transaction: ZpanAuthorizationTransaction = {
    purpose: 'zpan-authorization',
    endpoint,
    client,
    state,
    codeVerifier,
    expiresAt,
  }
  return { authorizationUrl, transaction: await encryptConnectorPayload(secret, transaction), expiresAt }
}

export async function completeZpanAuthorization(
  deps: Pick<StorageDeps, 'zpanOAuth'>,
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
): Promise<{ endpoint: string; authorization: string }> {
  const oauth = requireZpanOAuth(deps)
  const transaction = input.transaction
    ? await unsealTransaction<ZpanAuthorizationTransaction>(secret, input.transaction, 'zpan-authorization')
    : null
  if (!transaction || transaction.expiresAt < now) {
    throw new ZpanAuthorizationError('The ZPan authorization expired or was started elsewhere; start it again.')
  }
  if (!input.state || input.state !== transaction.state) {
    throw new ZpanAuthorizationError('The ZPan authorization does not match the one Airtrove started; start it again.')
  }
  if (input.error) {
    throw new ZpanAuthorizationError(
      input.error === 'access_denied'
        ? 'The authorization was declined in ZPan.'
        : `ZPan did not authorize Airtrove (${input.error})${input.errorDescription ? `: ${input.errorDescription}` : '.'}`,
    )
  }
  if (!input.code) throw new ZpanAuthorizationError('ZPan returned no authorization code.')
  const tokens = await oauth.redeemCode(transaction.endpoint, {
    client: transaction.client,
    code: input.code,
    redirectUri: input.redirectUri,
    codeVerifier: transaction.codeVerifier,
  })
  const grant: ZpanGrant = {
    purpose: 'zpan-grant',
    endpoint: transaction.endpoint,
    client: transaction.client,
    refreshToken: tokens.refreshToken,
    expiresAt: now + GRANT_TTL_MS,
  }
  return { endpoint: transaction.endpoint, authorization: await encryptConnectorPayload(secret, grant) }
}

export async function redeemZpanGrant(
  secret: string,
  authorization: string,
  endpoint: string,
  now = Date.now(),
): Promise<StorageCredentialsInput> {
  const grant = await unsealZpanGrant(secret, authorization, endpoint, now)
  return { clientId: grant.client.clientId, clientSecret: grant.client.clientSecret, refreshToken: grant.refreshToken }
}

export interface ZpanDraftSession {
  credentials: StorageCredentialsInput
  session: StorageSession
  authorization(): Promise<string>
}

export async function openZpanDraftSession(
  deps: Pick<StorageDeps, 'zpanOAuth'>,
  secret: string,
  authorization: string,
  endpoint: string,
  now = Date.now(),
): Promise<ZpanDraftSession> {
  const oauth = requireZpanOAuth(deps)
  const grant = await unsealZpanGrant(secret, authorization, endpoint, now)
  const client: ZpanOAuthClient = { clientId: grant.client.clientId, clientSecret: grant.client.clientSecret }
  let refreshToken = grant.refreshToken
  let cached: { accessToken: string; expiresAt: number } | null = null
  return {
    credentials: { clientId: client.clientId, clientSecret: client.clientSecret, refreshToken },
    session: {
      async accessToken() {
        if (cached && isFresh(cached.expiresAt)) return cached.accessToken
        const tokens = await oauth.refresh(grant.endpoint, { client, refreshToken })
        refreshToken = tokens.refreshToken
        cached = { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt }
        return tokens.accessToken
      },
      invalidate() {
        cached = null
      },
    },
    async authorization() {
      return encryptConnectorPayload(secret, { ...grant, refreshToken })
    },
  }
}

async function unsealZpanGrant(
  secret: string,
  authorization: string,
  endpoint: string,
  now: number,
): Promise<ZpanGrant> {
  const grant = await unsealTransaction<ZpanGrant>(secret, authorization, 'zpan-grant')
  if (!grant || grant.expiresAt < now) {
    throw new ZpanAuthorizationError('The ZPan authorization expired; authorize the storage again.')
  }
  if (grant.endpoint !== zpanOrigin(endpoint)) {
    throw new ZpanAuthorizationError(`The ZPan authorization is for ${grant.endpoint}, not ${zpanOrigin(endpoint)}.`)
  }
  return grant
}

export function createZpanSession(
  deps: Pick<StorageDeps, 'zpanOAuth' | 'storagesRepo' | 'leases'>,
  secret: string,
  storageId: string,
  credentials: StorageCredentialsInput,
): StorageSession {
  return createRotatingSession(deps, secret, storageId, credentials, zpanRotation(deps))
}

export async function refreshZpanSessions(
  deps: Pick<StorageDeps, 'zpanOAuth' | 'storagesRepo' | 'leases'>,
  secret: string,
): Promise<void> {
  if (!deps.zpanOAuth) return
  await refreshRotatingSessions(deps, secret, 'zpan', zpanRotation(deps))
}

function zpanRotation(deps: Pick<StorageDeps, 'zpanOAuth'>): TokenRotation {
  return {
    provider: 'ZPan',
    unauthorized: (message) => new ZpanAuthorizationError(message),
    async rotate({ clientId, clientSecret, refreshToken }, record) {
      const oauth = requireZpanOAuth(deps)
      if (!clientId || !clientSecret || !refreshToken) {
        throw new ZpanAuthorizationError('The ZPan storage is not authorized; authorize it again in Admin › Storages.')
      }
      try {
        return await oauth.refresh(record.endpoint, { client: { clientId, clientSecret }, refreshToken })
      } catch (error) {
        if (error instanceof ZpanGrantError) {
          throw new ZpanAuthorizationError(
            'ZPan no longer accepts Airtrove’s authorization; authorize the storage again in Admin › Storages.',
            { cause: error },
          )
        }
        throw error
      }
    },
  }
}

function requireZpanOAuth(deps: Pick<StorageDeps, 'zpanOAuth'>): ZpanOAuth {
  if (!deps.zpanOAuth) throw new ResourceUnavailableError('ZPan OAuth is not configured.')
  return deps.zpanOAuth
}
