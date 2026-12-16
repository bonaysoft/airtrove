import { z } from 'zod'
import type { MusicProxy } from '../../../domain/music-proxy'
import {
  type MusicAvailabilityProviderDetails,
  MusicResourceUnavailableError,
  type MusicTrackAvailabilityResult,
} from '../../../ports'
import { decodeCookie, readLoginCookie } from '../music-web-session'
import { directFetch, type MusicFetch, MusicProxyError, proxyFetch } from '../proxy-fetch'

const MUSIC_API = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
const PROXIED_MUSIC_API = 'http://u.y.qq.com/cgi-bin/musicu.fcg'
export const QQ_MUSIC_ORIGIN = 'https://y.qq.com'
const QQ_MUSIC_APP_VERSION = 20_090_008
export const songMid = z.string().regex(/^[A-Za-z0-9]{14}$/)
export const musicCredentials = z.object({
  musicId: z.string().regex(/^[1-9]\d{0,19}$/),
  musicKey: z.string().regex(/^[A-Za-z0-9_+./=%-]{1,2048}$/),
  expiresAt: z.number().int().nullable(),
})
export type QqMusicCredentials = z.infer<typeof musicCredentials>

export interface QqMusicConnection {
  account: QqMusicCredentials | null
  send: MusicFetch
  api: string
}

export function qqMusicConnection(account: QqMusicCredentials | null, proxy: MusicProxy | null): QqMusicConnection {
  if (!proxy) return { account, send: directFetch, api: MUSIC_API }
  return { account, send: proxyFetch(proxy), api: PROXIED_MUSIC_API }
}

const rpcAnswer = z.object({
  code: z.number().int(),
  req: z.object({ code: z.number().int(), data: z.unknown() }).optional(),
})

export function qqMusicUnavailable(
  reason: NonNullable<MusicTrackAvailabilityResult['reason']>,
  message: string,
  code?: number,
  providerDetails: MusicAvailabilityProviderDetails = {},
): MusicResourceUnavailableError {
  return new MusicResourceUnavailableError(message, {
    status: ['risk_control', 'rate_limited', 'malformed_response', 'provider_error'].includes(reason)
      ? 'unknown'
      : 'unavailable',
    reason,
    providerCode: code === undefined ? null : String(code),
    providerDetails,
  })
}

type QqMusicClient = 'web' | 'web-login' | 'app'

export async function qqMusicCall(
  module: string,
  method: string,
  param: Record<string, unknown>,
  connection: QqMusicConnection,
  client: Exclude<QqMusicClient, 'web-login'> = 'web',
): Promise<unknown> {
  return (await requestQqMusic(module, method, param, connection, client)).data
}

export async function exchangeQqMusicWechatCode(code: string, appId: string) {
  const { data, headers } = await requestQqMusic(
    'music.login.LoginServer',
    'Login',
    { code, strAppid: appId },
    qqMusicConnection(null, null),
    'web-login',
  )
  const cookies = new Map<string, string>()
  const url = new URL(MUSIC_API)
  for (const header of headers.getSetCookie()) {
    const cookie = readLoginCookie(header, url)
    if (cookie?.value && (cookie.expiresAt === null || cookie.expiresAt > Date.now())) {
      cookies.set(cookie.name, decodeCookie(cookie.value))
    }
  }
  return { data, cookies }
}

async function requestQqMusic(
  module: string,
  method: string,
  param: Record<string, unknown>,
  { account, send, api }: QqMusicConnection,
  client: QqMusicClient,
) {
  if (account?.expiresAt && account.expiresAt <= Date.now()) throw signedOut()
  const headers = new Headers({
    'Content-Type': client === 'web-login' ? 'application/x-www-form-urlencoded' : 'application/json',
    Origin: QQ_MUSIC_ORIGIN,
    Referer: `${QQ_MUSIC_ORIGIN}/`,
  })
  if (account) {
    const uin = client === 'app' ? account.musicId : `o${account.musicId}`
    headers.set(
      'Cookie',
      `uin=${uin}; qqmusic_uin=${account.musicId}; qqmusic_key=${account.musicKey}; qm_keyst=${account.musicKey}`,
    )
  }
  const comm = client === 'app' ? appComm(account) : webComm(account, client === 'web-login')
  let response: Response
  try {
    response = await send(api, {
      method: 'POST',
      headers,
      body: JSON.stringify({ comm, req: { module, method, param } }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (error instanceof MusicProxyError) {
      throw qqMusicUnavailable('provider_error', `QQ Music did not answer through the proxy. ${error.message}`)
    }
    throw qqMusicUnavailable('provider_error', 'QQ Music did not answer.')
  }
  if (response.status === 401) throw signedOut(response.status)
  if (response.status === 403) throw qqMusicUnavailable('risk_control', 'QQ Music refused the request.', 403)
  if (response.status === 429) throw qqMusicUnavailable('rate_limited', 'QQ Music is receiving too many requests.', 429)
  if (!response.ok) throw qqMusicUnavailable('provider_error', 'QQ Music did not answer.', response.status)
  const decoded = rpcAnswer.safeParse(await response.json().catch(() => null))
  if (!decoded.success) throw qqMusicUnavailable('malformed_response', 'QQ Music returned an unexpected answer.')
  const { code, req } = decoded.data
  const failure = code || req?.code
  if (failure === 1000 || failure === -10000) throw signedOut(failure)
  if (failure) throw qqMusicUnavailable('provider_error', 'QQ Music refused the request.', failure)
  if (!req) throw qqMusicUnavailable('malformed_response', 'QQ Music returned an unexpected answer.')
  return { data: req.data, headers: response.headers }
}

function webComm(account: QqMusicCredentials | null, login: boolean) {
  return {
    ct: 24,
    cv: 0,
    tmeLoginType: '1',
    ...(login ? { tmeAppID: 'qqmusic', platform: 'yqq', g_tk: 5381 } : { format: 'json' }),
    ...(account && { uin: account.musicId, qq: account.musicId, authst: account.musicKey }),
  }
}

function appComm(account: QqMusicCredentials | null) {
  return {
    ct: 11,
    cv: QQ_MUSIC_APP_VERSION,
    v: QQ_MUSIC_APP_VERSION,
    chid: '10003505',
    tmeAppID: 'qqmusic',
    ...(account && {
      qq: account.musicId,
      authst: account.musicKey,
      tmeLoginType: account.musicKey.startsWith('W_X') ? 1 : 2,
    }),
  }
}

export function signedOut(code?: number): MusicResourceUnavailableError {
  return qqMusicUnavailable('authentication_required', 'Sign in to the QQ Music account again.', code)
}
