import {
  AliyunDriveOAuthError,
  type AliyunDriveRelay,
  type AliyunDriveScanStatus,
  type AliyunDriveTokens,
} from '../ports'
import { ALIYUNDRIVE_OPENAPI, readAliyunDriveAccount } from './aliyundrive-oauth'

const RELAY_DRIVER = { driver_txt: 'alicloud_qr', server_use: 'true' }
const SCAN_STATUSES: Record<string, AliyunDriveScanStatus> = {
  WaitLogin: 'waiting',
  ScanSuccess: 'scanned',
  LoginSuccess: 'confirmed',
  QRCodeExpired: 'expired',
}

export function createAliyunDriveRelay(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => number = () => Date.now(),
): AliyunDriveRelay {
  const reach: typeof fetch = async (input, init) => {
    try {
      return await fetchImpl(input, init)
    } catch (error) {
      const origin = new URL(input instanceof Request ? input.url : input).origin
      throw new AliyunDriveOAuthError(
        `Could not reach ${origin}${error instanceof Error && error.message ? `: ${error.message}` : '.'}`,
        { cause: error },
      )
    }
  }

  async function relayJson(url: URL, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await reach(url, { ...init, headers: { Accept: 'application/json', ...init?.headers } })
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (!response.ok || !payload) {
      const text = typeof payload?.text === 'string' && payload.text ? `: ${payload.text}` : '.'
      throw new AliyunDriveOAuthError(
        `The online API at ${url.origin} refused the request (HTTP ${response.status})${text}`,
      )
    }
    return payload
  }

  return {
    async startScan(relay) {
      const url = relayUrl(relay, '/alicloud/requests', RELAY_DRIVER)
      const payload = await relayJson(url)
      const qrCodeUrl = payload.text
      const sid = payload.sid
      if (typeof qrCodeUrl !== 'string' || !qrCodeUrl || typeof sid !== 'string' || !sid) {
        throw new AliyunDriveOAuthError(`The online API at ${url.origin} answered without a code to scan.`)
      }
      return { qrCodeUrl, sid }
    },

    async scanStatus(sid) {
      const response = await reach(`${ALIYUNDRIVE_OPENAPI}/oauth/qrcode/${encodeURIComponent(sid)}/status`, {
        headers: { Accept: 'application/json' },
      })
      const payload = (await response.json().catch(() => null)) as { status?: unknown } | null
      const status = typeof payload?.status === 'string' ? SCAN_STATUSES[payload.status] : undefined
      if (!response.ok || !status) {
        throw new AliyunDriveOAuthError(
          `Aliyun Drive did not tell whether the code was scanned (HTTP ${response.status}${typeof payload?.status === 'string' ? `, ${payload.status}` : ''}).`,
        )
      }
      return status
    },

    async redeemScan({ relay, sid }) {
      const url = relayUrl(relay, '/alicloud/callback', { code: sid })
      const payload = await relayJson(url, {
        headers: { Cookie: `driver_txt=${RELAY_DRIVER.driver_txt}; server_use=${RELAY_DRIVER.server_use}` },
      })
      const tokens = readTokens(url, payload, null, now)
      return { ...tokens, account: await readAliyunDriveAccount(reach, tokens.accessToken) }
    },

    async refresh({ relay, refreshToken }) {
      const url = relayUrl(relay, '/alicloud/renewapi', { ...RELAY_DRIVER, refresh_ui: refreshToken })
      return readTokens(url, await relayJson(url), refreshToken, now)
    },
  }
}

function relayUrl(relay: string, path: string, query: Record<string, string>): URL {
  const url = new URL(`${relay.replace(/\/+$/u, '')}${path}`)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  return url
}

function readTokens(
  url: URL,
  payload: Record<string, unknown>,
  previousRefreshToken: string | null,
  now: () => number,
): AliyunDriveTokens {
  const accessToken = payload.access_token
  const refreshToken = payload.refresh_token
  if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken) {
    const text = typeof payload.text === 'string' && payload.text ? `: ${payload.text}` : '.'
    throw new AliyunDriveOAuthError(`The online API at ${url.origin} answered without a sign-in${text}`)
  }
  // [spec: storages/aliyundrive-scanned]
  if (previousRefreshToken && jwtClaim(previousRefreshToken, 'sub') !== jwtClaim(refreshToken, 'sub')) {
    throw new AliyunDriveOAuthError(`The online API at ${url.origin} answered with the sign-in of another account.`)
  }
  const expiresIn = payload.expires_in
  const expiresAt = typeof expiresIn === 'number' && expiresIn > 0 ? now() + expiresIn * 1000 : jwtExpiry(accessToken)
  if (expiresAt === null) {
    throw new AliyunDriveOAuthError(
      `The online API at ${url.origin} answered without the lifetime of its access token.`,
    )
  }
  return { accessToken, refreshToken, expiresAt }
}

function jwtExpiry(token: string): number | null {
  const exp = jwtClaim(token, 'exp')
  return typeof exp === 'number' && exp > 0 ? exp * 1000 : null
}

function jwtClaim(token: string, claim: string): unknown {
  const segment = token.split('.')[1]
  if (!segment) return undefined
  try {
    const json = atob(segment.replaceAll('-', '+').replaceAll('_', '/'))
    return (JSON.parse(json) as Record<string, unknown>)[claim]
  } catch {
    return undefined
  }
}
