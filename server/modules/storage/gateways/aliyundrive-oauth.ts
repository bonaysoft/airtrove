import { AliyunDriveGrantError, type AliyunDriveOAuth, AliyunDriveOAuthError, type AliyunDriveTokens } from '../ports'

export const ALIYUNDRIVE_OPENAPI = 'https://openapi.alipan.com'
const SCOPE = 'user:base,file:all:read,file:all:write'
const REFUSED_GRANT_CODES = new Set([
  'InvalidCode',
  'RefreshTokenExpired',
  'RefreshTokenInvalid',
  'InvalidClientId',
  'InvalidClientSecret',
  'AppNotExists',
  'PermissionDenied',
])

export function createAliyunDriveOAuth(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => number = () => Date.now(),
): AliyunDriveOAuth {
  async function token(body: Record<string, string>): Promise<AliyunDriveTokens> {
    const response = await fetchImpl(`${ALIYUNDRIVE_OPENAPI}/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (!response.ok) {
      const code = typeof payload?.code === 'string' ? payload.code : null
      const message = typeof payload?.message === 'string' ? payload.message : null
      const text = `Aliyun Drive refused the sign-in (HTTP ${response.status}${code ? `, ${code}` : ''})${message ? `: ${message}` : '.'}`
      if (response.status === 401 || (code && REFUSED_GRANT_CODES.has(code))) throw new AliyunDriveGrantError(text)
      throw new AliyunDriveOAuthError(text)
    }
    const accessToken = payload?.access_token
    const refreshToken = payload?.refresh_token
    const expiresIn = payload?.expires_in
    if (typeof accessToken !== 'string' || !accessToken) {
      throw new AliyunDriveOAuthError('Aliyun Drive answered the sign-in without an access token.')
    }
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new AliyunDriveOAuthError('Aliyun Drive answered the sign-in without a refresh token.')
    }
    if (typeof expiresIn !== 'number' || expiresIn <= 0) {
      throw new AliyunDriveOAuthError('Aliyun Drive answered the sign-in without the lifetime of its access token.')
    }
    return { accessToken, refreshToken, expiresAt: now() + expiresIn * 1000 }
  }

  return {
    authorizationUrl(input) {
      const query = new URLSearchParams({
        client_id: input.clientId,
        redirect_uri: input.redirectUri,
        scope: SCOPE,
        response_type: 'code',
        state: input.state,
        drive: 'resource,backup',
      }).toString()
      return `${ALIYUNDRIVE_OPENAPI}/oauth/authorize?${query}`
    },

    async redeemCode(input) {
      const tokens = await token({
        client_id: input.client.clientId,
        client_secret: input.client.clientSecret,
        grant_type: 'authorization_code',
        code: input.code,
      })
      return { ...tokens, account: await readAliyunDriveAccount(fetchImpl, tokens.accessToken) }
    },

    refresh(input) {
      return token({
        client_id: input.client.clientId,
        client_secret: input.client.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: input.refreshToken,
      })
    },
  }
}

export async function readAliyunDriveAccount(fetchImpl: typeof fetch, accessToken: string): Promise<string | null> {
  const response = await fetchImpl(`${ALIYUNDRIVE_OPENAPI}/oauth/users/info`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    throw new AliyunDriveOAuthError(`Aliyun Drive did not answer for the authorized account (HTTP ${response.status}).`)
  }
  const body = (await response.json().catch(() => null)) as { name?: unknown } | null
  return typeof body?.name === 'string' && body.name ? body.name : null
}
