import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DriveDeviceAuth, DriveDeviceClient } from '../../ports'
import { DriveError } from './client'
import { driveCall } from './tree'

const passport = 'https://passportapi.115.com/open'
const baidu = 'https://openapi.baidu.com/oauth/2.0'
const text = z.string().min(1).max(4096)
const seconds = z.coerce.number().int().positive()
const tokens = z.object({ access_token: text, refresh_token: text.optional(), expires_in: seconds })
const qr = z.object({ uid: text, time: seconds, sign: text, qrcode: text })
const code = z.object({
  device_code: text,
  user_code: text,
  verification_url: text,
  expires_in: seconds,
  interval: seconds.optional(),
})

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value)
  if (!result.success) throw new DriveError('authorization')
  return result.data
}

function app(client: DriveDeviceClient) {
  if (!client.clientSecret) throw new DriveError('authorization')
  return { client_id: client.clientId, client_secret: client.clientSecret }
}

function grant(data: unknown, existing?: string) {
  const result = parse(tokens, data)
  const refreshToken = result.refresh_token ?? existing
  if (!refreshToken) throw new DriveError('authorization')
  return { accessToken: result.access_token, refreshToken, expiresAt: Date.now() + result.expires_in * 1000 }
}

async function send(request: typeof fetch, url: string, form?: Record<string, string>) {
  const response = await request(url, {
    method: form ? 'POST' : 'GET',
    body: form ? new URLSearchParams(form) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status >= 500) throw new DriveError('unavailable')
  if (!response.ok && response.status !== 400) throw new DriveError('authorization')
  try {
    return await response.json()
  } catch {
    throw new DriveError('invalid')
  }
}
export function drive115Auth(request: typeof fetch = (input, init) => globalThis.fetch(input, init)): DriveDeviceAuth {
  const account = async (url: string, form?: Record<string, string>) => {
    const result = parse(
      z.object({ state: z.union([z.literal(1), z.literal(true)]), data: z.unknown() }),
      await send(request, url, form),
    )
    return result.data
  }
  return {
    start: (client) =>
      driveCall(async () => {
        const verifier = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
        const challenge = createHash('sha256').update(verifier).digest('base64')
        const result = parse(
          qr,
          await account(`${passport}/authDeviceCode`, {
            client_id: client.clientId,
            code_challenge: challenge,
            code_challenge_method: 'sha256',
          }),
        )
        return {
          state: { deviceCode: result.uid, challenge: { verifier, time: result.time, sign: result.sign } },
          qrText: result.qrcode,
          interval: 2,
          expiresIn: 180,
        }
      }),
    check: (_client, state) =>
      driveCall(async () => {
        if (!state.challenge) throw new DriveError('invalid')
        const { time, sign, verifier } = state.challenge
        const qs = new URLSearchParams({ uid: state.deviceCode, time: String(time), sign })
        const { status } = parse(
          z.object({ status: z.number() }),
          await account(`https://qrcodeapi.115.com/get/status/?${qs}`),
        )
        if (status === 0) return 'waiting' as const
        if (status === 1) return 'scanned' as const
        if (status !== 2) throw new DriveError('authorization')
        return grant(await account(`${passport}/deviceCodeToToken`, { uid: state.deviceCode, code_verifier: verifier }))
      }),
    refresh: (_client, refreshToken) =>
      driveCall(async () =>
        grant(await account(`${passport}/refreshToken`, { refresh_token: refreshToken }), refreshToken),
      ),
  }
}
const BAIDU_RELAY_DEFAULT_EXPIRES_SECONDS = 25 * 24 * 3600
const baiduRelayEnvelope = z.object({
  source: z.literal('openlist'),
  accessToken: text,
  refreshToken: text,
  expiresAt: z.number().int().positive(),
})

function parseBaiduRelayEnvelope(raw: string) {
  if (!raw.trim().startsWith('{')) return null
  try {
    const parsed = baiduRelayEnvelope.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function normalizeBaiduRelay(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  const url = URL.parse(trimmed)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new DriveError('authorization')
  }
  const basePath = url.pathname.replace(/\/+$/u, '')
  const path = basePath.endsWith('/baiduyun/renewapi') ? basePath : `${basePath}/baiduyun/renewapi`
  return `${url.origin}${path}`
}

async function verifyBaiduRelayAccessToken(
  request: typeof fetch,
  relay: string,
  rawAccessToken: string,
  rawRefreshToken: string,
) {
  normalizeBaiduRelay(relay)
  const accessToken = rawAccessToken.trim()
  const refreshToken = rawRefreshToken.trim()
  if (!accessToken || !refreshToken) throw new DriveError('authorization')
  const quotaUrl = new URL('https://pan.baidu.com/api/quota')
  quotaUrl.search = new URLSearchParams({ access_token: accessToken, checkfree: '1', checkexpire: '1' }).toString()
  const result = await send(request, quotaUrl.href)
  parse(z.object({ errno: z.literal(0) }), result)
  const expiresAt = Date.now() + BAIDU_RELAY_DEFAULT_EXPIRES_SECONDS * 1000
  return {
    accessToken,
    refreshToken: JSON.stringify({
      source: 'openlist' as const,
      accessToken,
      refreshToken,
      expiresAt,
    }),
    expiresAt,
  }
}

async function refreshBaiduRelay(request: typeof fetch, relay: string, rawRefreshToken: string) {
  const cached = parseBaiduRelayEnvelope(rawRefreshToken)
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return {
      accessToken: cached.accessToken,
      refreshToken: rawRefreshToken,
      expiresAt: cached.expiresAt,
    }
  }
  const token = (cached ? cached.refreshToken : rawRefreshToken).trim()
  if (!token) throw new DriveError('authorization')
  const endpoint = new URL(normalizeBaiduRelay(relay))
  endpoint.search = new URLSearchParams({
    driver_txt: 'baiduyun_go',
    refresh_ui: token,
    server_use: 'true',
  }).toString()
  const result = await send(request, endpoint.href)
  const parsed = parse(
    z.object({
      access_token: text,
      refresh_token: text.optional(),
      expires_in: seconds.optional(),
    }),
    result,
  )
  const nextRefresh = parsed.refresh_token ?? token
  const expiresAt = Date.now() + (parsed.expires_in ?? BAIDU_RELAY_DEFAULT_EXPIRES_SECONDS) * 1000
  return {
    accessToken: parsed.access_token,
    refreshToken: JSON.stringify({
      source: 'openlist' as const,
      accessToken: parsed.access_token,
      refreshToken: nextRefresh,
      expiresAt,
    }),
    expiresAt,
  }
}

export function baiduAuth(request: typeof fetch = (input, init) => globalThis.fetch(input, init)): DriveDeviceAuth {
  return {
    start: (client) =>
      driveCall(async () => {
        const result = parse(
          code,
          await send(request, `${baidu}/device/code`, {
            client_id: client.clientId,
            response_type: 'device_code',
            scope: 'basic,netdisk',
          }),
        )
        const url = URL.parse(result.verification_url)
        if (
          !url ||
          !['openapi.baidu.com', 'openapi.baidu.cn', 'pan.baidu.com'].includes(url.hostname) ||
          url.username ||
          url.password ||
          url.port
        )
          throw new DriveError('invalid')
        return {
          state: { deviceCode: result.device_code },
          userCode: result.user_code,
          verificationUrl: `https://${url.host}${url.pathname}${url.search}`,
          interval: Math.max(5, result.interval ?? 5),
          expiresIn: result.expires_in,
        }
      }),
    check: (client, state) =>
      driveCall(async () => {
        const result = await send(request, `${baidu}/token`, {
          ...app(client),
          grant_type: 'device_token',
          code: state.deviceCode,
        })
        if (z.object({ error: z.enum(['authorization_pending', 'slow_down']) }).safeParse(result).success)
          return 'waiting' as const
        return grant(result)
      }),
    importTokens: (client, accessToken, refreshToken) =>
      driveCall(() => verifyBaiduRelayAccessToken(request, client.clientId, accessToken, refreshToken)),
    refresh: (client, refreshToken) =>
      driveCall(async () => {
        if (!client.clientSecret && /^https?:\/\//iu.test(client.clientId)) {
          return refreshBaiduRelay(request, client.clientId, refreshToken)
        }
        return grant(
          await send(request, `${baidu}/token`, {
            ...app(client),
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
          }),
          refreshToken,
        )
      }),
  }
}
