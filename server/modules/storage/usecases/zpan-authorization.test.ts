import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryLeases } from '@server/modules/platform/testing'
import type { Deps } from '@server/modules/views/usecases/deps'
import { describe, expect, it, vi } from 'vitest'
import { type StorageRecord, ZpanGrantError, type ZpanOAuth } from '../ports'
import {
  completeZpanAuthorization,
  createZpanSession,
  redeemZpanGrant,
  refreshZpanSessions,
  startZpanAuthorization,
  ZpanAuthorizationError,
} from './zpan-authorization'

const SECRET = '0123456789abcdef0123456789abcdef'
const ENDPOINT = 'https://drive.zpan.test'
const REDIRECT_URI = 'https://app.test/api/storages/zpan/callback'

function fakeZpanOAuth() {
  let issued = 0
  const live = new Set<string>()
  const issue = () => {
    issued += 1
    const refreshToken = `refresh-${issued}`
    live.add(refreshToken)
    return { accessToken: `access-${issued}`, refreshToken, expiresAt: Date.now() + 15 * 60 * 1000 }
  }
  const oauth = {
    register: vi.fn(async () => ({ clientId: 'client-1', clientSecret: 'client-secret-1' })),
    authorizationUrl: vi.fn(
      async (endpoint: string, input: { state: string; codeChallenge: string }) =>
        `${endpoint}/api/auth/oauth2/authorize?state=${input.state}&code_challenge=${input.codeChallenge}`,
    ),
    redeemCode: vi.fn(async () => issue()),
    refresh: vi.fn(async (_endpoint: string, input: { refreshToken: string }) => {
      if (!live.delete(input.refreshToken)) throw new ZpanGrantError('invalid_grant')
      return issue()
    }),
  } satisfies ZpanOAuth
  return { oauth, revokeAll: () => live.clear() }
}

async function authorize(oauth: ZpanOAuth, endpoint = ENDPOINT) {
  const started = await startZpanAuthorization({ zpanOAuth: oauth }, SECRET, { endpoint, redirectUri: REDIRECT_URI })
  const state = new URL(started.authorizationUrl).searchParams.get('state') ?? undefined
  return completeZpanAuthorization({ zpanOAuth: oauth }, SECRET, {
    transaction: started.transaction,
    state,
    code: 'code-1',
    error: undefined,
    errorDescription: undefined,
    redirectUri: REDIRECT_URI,
  })
}

async function storageWith(oauth: ZpanOAuth) {
  const { authorization } = await authorize(oauth)
  const credentials = await redeemZpanGrant(SECRET, authorization, ENDPOINT)
  const record = {
    id: 'storage-1',
    kind: 'zpan',
    endpoint: ENDPOINT,
    credentialsEncrypted: await encryptConnectorPayload(SECRET, credentials),
  } as StorageRecord
  const saveCredentials = vi.fn(async (_id: string, credentialsEncrypted: string) => {
    record.credentialsEncrypted = credentialsEncrypted
    return true
  })
  const deps = {
    zpanOAuth: oauth,
    leases: createMemoryLeases(),
    storagesRepo: {
      get: async () => record,
      listEnabled: async () => [record],
      saveCredentials,
    } as unknown as Deps['storagesRepo'],
  }
  return { deps, record, credentials, saveCredentials }
}

describe('ZPan authorization', () => {
  it('registers Airtrove, sends the user to ZPan with PKCE, and seals the redeemed grant for its endpoint', async () => {
    const { oauth } = fakeZpanOAuth()
    const started = await startZpanAuthorization({ zpanOAuth: oauth }, SECRET, {
      endpoint: `${ENDPOINT}/some/path`,
      redirectUri: REDIRECT_URI,
    })
    expect(oauth.register).toHaveBeenCalledWith(ENDPOINT, REDIRECT_URI)
    const url = new URL(started.authorizationUrl)
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(started.transaction).not.toContain('client-secret-1')

    const completed = await completeZpanAuthorization({ zpanOAuth: oauth }, SECRET, {
      transaction: started.transaction,
      state: url.searchParams.get('state') ?? undefined,
      code: 'code-1',
      error: undefined,
      errorDescription: undefined,
      redirectUri: REDIRECT_URI,
    })
    const [, redeemed] = oauth.redeemCode.mock.calls[0] as unknown as [string, { codeVerifier: string }]
    const challenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(redeemed.codeVerifier))),
      ),
    )
      .replace(/\+/gu, '-')
      .replace(/\//gu, '_')
      .replace(/=+$/u, '')
    expect(challenge).toBe(url.searchParams.get('code_challenge'))
    expect(completed.endpoint).toBe(ENDPOINT)
    expect(completed.authorization).not.toContain('refresh-1')

    await expect(redeemZpanGrant(SECRET, completed.authorization, `${ENDPOINT}/`)).resolves.toEqual({
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      refreshToken: 'refresh-1',
    })
    await expect(redeemZpanGrant(SECRET, completed.authorization, 'https://other.zpan.test')).rejects.toThrow(
      ZpanAuthorizationError,
    )
    await expect(
      redeemZpanGrant(SECRET, completed.authorization, ENDPOINT, Date.now() + 2 * 60 * 60 * 1000),
    ).rejects.toThrow('expired')
    await expect(redeemZpanGrant(SECRET, started.transaction, ENDPOINT)).rejects.toThrow(ZpanAuthorizationError)
  })

  it('refuses a callback with another state, no transaction, or a declined consent', async () => {
    const { oauth } = fakeZpanOAuth()
    const started = await startZpanAuthorization({ zpanOAuth: oauth }, SECRET, {
      endpoint: ENDPOINT,
      redirectUri: REDIRECT_URI,
    })
    const callback = {
      transaction: started.transaction,
      state: new URL(started.authorizationUrl).searchParams.get('state') ?? undefined,
      code: 'code-1',
      error: undefined as string | undefined,
      errorDescription: undefined,
      redirectUri: REDIRECT_URI,
    }
    const deps = { zpanOAuth: oauth }
    await expect(completeZpanAuthorization(deps, SECRET, { ...callback, state: 'forged' })).rejects.toThrow(
      'does not match',
    )
    await expect(completeZpanAuthorization(deps, SECRET, { ...callback, transaction: undefined })).rejects.toThrow(
      'start it again',
    )
    await expect(
      completeZpanAuthorization(deps, SECRET, { ...callback, code: undefined, error: 'access_denied' }),
    ).rejects.toThrow('declined')
    await expect(completeZpanAuthorization(deps, SECRET, callback, Date.now() + 11 * 60 * 1000)).rejects.toThrow(
      'expired',
    )
    expect(oauth.redeemCode).not.toHaveBeenCalled()
  })

  it('refuses an address that is not an http(s) URL', async () => {
    const { oauth } = fakeZpanOAuth()
    await expect(
      startZpanAuthorization({ zpanOAuth: oauth }, SECRET, { endpoint: 'ftp://zpan.test', redirectUri: REDIRECT_URI }),
    ).rejects.toThrow(ZpanAuthorizationError)
    await expect(
      startZpanAuthorization({ zpanOAuth: oauth }, SECRET, { endpoint: 'not a url', redirectUri: REDIRECT_URI }),
    ).rejects.toThrow(ZpanAuthorizationError)
    expect(oauth.register).not.toHaveBeenCalled()
  })
})

describe('ZPan session', () => {
  it('refreshes once for concurrent callers, saves the rotated refresh token, and reuses the access token', async () => {
    const { oauth } = fakeZpanOAuth()
    const { deps, record, saveCredentials } = await storageWith(oauth)
    const session = createZpanSession(deps, SECRET, record.id, record.credentialsEncrypted)

    const tokens = await Promise.all([session.accessToken(), session.accessToken(), session.accessToken()])
    expect(new Set(tokens)).toEqual(new Set(['access-2']))
    expect(oauth.refresh).toHaveBeenCalledTimes(1)
    expect(saveCredentials).toHaveBeenCalledTimes(1)
    await expect(decryptConnectorPayload(SECRET, record.credentialsEncrypted)).resolves.toMatchObject({
      refreshToken: 'refresh-2',
    })

    await expect(session.accessToken()).resolves.toBe('access-2')
    expect(oauth.refresh).toHaveBeenCalledTimes(1)

    session.invalidate()
    await expect(session.accessToken()).resolves.toBe('access-3')
    expect(oauth.refresh).toHaveBeenLastCalledWith(ENDPOINT, {
      client: { clientId: 'client-1', clientSecret: 'client-secret-1' },
      refreshToken: 'refresh-2',
    })
  })

  it('asks for a new authorization once ZPan refuses the refresh token', async () => {
    const { oauth, revokeAll } = fakeZpanOAuth()
    const { deps, record, saveCredentials } = await storageWith(oauth)
    revokeAll()
    const session = createZpanSession(deps, SECRET, `${record.id}-revoked`, record.credentialsEncrypted)
    await expect(session.accessToken()).rejects.toThrow('authorize the storage again')
    expect(saveCredentials).not.toHaveBeenCalled()
  })

  it('asks for a new authorization when the storage was removed while its session refreshed', async () => {
    const { oauth } = fakeZpanOAuth()
    const { deps, record } = await storageWith(oauth)
    const removed = { ...deps, storagesRepo: { ...deps.storagesRepo, get: async () => null } as Deps['storagesRepo'] }
    const session = createZpanSession(removed, SECRET, `${record.id}-removed`, record.credentialsEncrypted)
    await expect(session.accessToken()).rejects.toThrow(ZpanAuthorizationError)
  })

  it('keeps idle ZPan storages alive by refreshing their tokens', async () => {
    const { oauth } = fakeZpanOAuth()
    const { deps, record } = await storageWith(oauth)
    await refreshZpanSessions(deps, SECRET)
    await refreshZpanSessions(deps, SECRET)
    expect(oauth.refresh).toHaveBeenCalledTimes(2)
    await expect(decryptConnectorPayload(SECRET, record.credentialsEncrypted)).resolves.toMatchObject({
      refreshToken: 'refresh-3',
    })
  })
})
