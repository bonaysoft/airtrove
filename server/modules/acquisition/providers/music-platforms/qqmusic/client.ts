import { z } from 'zod'
import { MusicResourceUnavailableError, type MusicTrackAvailabilityResult } from '../../../ports'

const MUSIC_API = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
export const QQ_MUSIC_ORIGIN = 'https://y.qq.com'
export const songMid = z.string().regex(/^[A-Za-z0-9]{14}$/)
export const musicCredentials = z.object({
  musicId: z.string().regex(/^[1-9]\d{0,19}$/),
  musicKey: z.string().regex(/^[A-Za-z0-9_+./=%-]{1,2048}$/),
  expiresAt: z.number().int().nullable(),
})
export type QqMusicCredentials = z.infer<typeof musicCredentials>

const rpcAnswer = z.object({
  code: z.number().int(),
  req: z.object({ code: z.number().int(), data: z.unknown() }).optional(),
})

export function qqMusicUnavailable(
  reason: NonNullable<MusicTrackAvailabilityResult['reason']>,
  message: string,
  code?: number,
): MusicResourceUnavailableError {
  return new MusicResourceUnavailableError(message, {
    status: ['risk_control', 'rate_limited', 'malformed_response', 'provider_error'].includes(reason)
      ? 'unknown'
      : 'unavailable',
    reason,
    providerCode: code === undefined ? null : String(code),
    providerDetails: {},
  })
}

export async function qqMusicCall(
  module: string,
  method: string,
  param: Record<string, unknown>,
  account: QqMusicCredentials | null,
): Promise<unknown> {
  if (account?.expiresAt && account.expiresAt <= Date.now()) throw signedOut()
  const headers = new Headers({
    'Content-Type': 'application/json',
    Origin: QQ_MUSIC_ORIGIN,
    Referer: `${QQ_MUSIC_ORIGIN}/`,
  })
  if (account) {
    headers.set(
      'Cookie',
      `uin=o${account.musicId}; qqmusic_uin=${account.musicId}; qqmusic_key=${account.musicKey}; qm_keyst=${account.musicKey}`,
    )
  }
  const comm = {
    ct: 24,
    cv: 0,
    format: 'json',
    tmeLoginType: '1',
    ...(account && { uin: account.musicId, qq: account.musicId, authst: account.musicKey }),
  }
  let response: Response
  try {
    response = await fetch(MUSIC_API, {
      method: 'POST',
      headers,
      body: JSON.stringify({ comm, req: { module, method, param } }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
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
  return req.data
}

export function signedOut(code?: number): MusicResourceUnavailableError {
  return qqMusicUnavailable('authentication_required', 'Sign in to the QQ Music account again.', code)
}
