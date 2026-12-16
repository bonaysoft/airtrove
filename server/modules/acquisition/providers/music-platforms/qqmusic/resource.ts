import type { MusicDownloadQuality } from '@shared/types/acquisition'
import { z } from 'zod'
import {
  type MusicAvailabilityProviderDetails,
  MusicResourceUnavailableError,
  type MusicTrackAvailabilityCheckResult,
  type ResolvedMusicResource,
} from '../../../ports'
import { type QqMusicCredentials, qqMusicCall, qqMusicUnavailable, signedOut, songMid } from './client'

const NO_PERMISSION = 104003

const FILES = {
  standard: { prefix: 'M500', extension: 'mp3', contentType: 'audio/mpeg', size: 'size_128mp3' },
  exhigh: { prefix: 'M800', extension: 'mp3', contentType: 'audio/mpeg', size: 'size_320mp3' },
  lossless: { prefix: 'F000', extension: 'flac', contentType: 'audio/flac', size: 'size_flac' },
  hires: { prefix: 'RS01', extension: 'flac', contentType: 'audio/flac', size: 'size_hires' },
} as const

const size = z.number().int().nonnegative()
const songDetail = z.object({
  track_info: z.object({
    mid: songMid,
    file: z.object({
      media_mid: songMid,
      size_128mp3: size,
      size_320mp3: size,
      size_flac: size,
      size_hires: size.optional(),
    }),
    pay: z.object({ pay_play: z.number().int(), pay_month: z.number().int() }).partial().optional(),
  }),
})
const cdnDispatch = z.object({ sip: z.array(z.string()) })
const playback = z.object({
  uin: z.union([z.string(), z.number()]).optional(),
  midurlinfo: z.array(
    z.object({
      songmid: songMid,
      result: z.number().int(),
      purl: z.string(),
      pneed: z.number().int().optional(),
      pneedbuy: z.number().int().optional(),
    }),
  ),
})

export async function resolveQqMusicTrack(
  account: QqMusicCredentials | null,
  { trackId, quality }: { trackId: string; quality: MusicDownloadQuality },
): Promise<ResolvedMusicResource> {
  if (!account) throw signedOut()
  if (!songMid.safeParse(trackId).success)
    throw qqMusicUnavailable('provider_unavailable', 'The QQ Music song MID is invalid.')
  const details = songDetail.safeParse(
    await qqMusicCall('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_mid: trackId }, account),
  )
  if (!details.success || details.data.track_info.mid !== trackId) {
    throw qqMusicUnavailable('malformed_response', 'QQ Music did not confirm the requested song.')
  }
  const format = FILES[quality]
  const file = details.data.track_info.file
  const expectedSize = file[format.size]
  if (!expectedSize)
    throw qqMusicUnavailable('provider_unavailable', 'QQ Music does not offer this quality for the song.')
  const filename = `${format.prefix}${file.media_mid}.${format.extension}`
  const guid = crypto.randomUUID().replaceAll('-', '')
  const answer = playback.safeParse(
    await qqMusicCall(
      'music.vkey.GetVkey',
      'UrlGetVkey',
      { guid, uin: account.musicId, songmid: [trackId], songtype: [0], filename: [filename], ctx: 0 },
      account,
      'app',
    ),
  )
  if (!answer.success) throw qqMusicUnavailable('malformed_response', 'QQ Music did not return a song file.')
  const item = answer.data.midurlinfo.find((candidate) => candidate.songmid === trackId)
  if (item?.pneed || item?.pneedbuy) {
    throw qqMusicUnavailable('trial_only', 'QQ Music did not authorize the complete song.')
  }
  if (!item?.purl || item.result !== 0) {
    throw refusal(account, item?.result, answer.data.uin, details.data.track_info.pay)
  }
  const cdn = cdnDispatch.safeParse(
    await qqMusicCall(
      'music.audioCdnDispatch.cdnDispatch',
      'GetCdnDispatch',
      { guid, uid: '0', use_new_domain: 1, use_ipv6: 1 },
      null,
      'app',
    ),
  )
  if (!cdn.success) throw qqMusicUnavailable('malformed_response', 'QQ Music did not name its audio servers.')
  const audioUrl = cdn.data.sip
    .flatMap((base) => {
      const url = qqMusicAudioUrl(item.purl, base)
      return url ? [url] : []
    })
    .find((url) => url.pathname.endsWith(`/${filename}`))
  if (!audioUrl) throw qqMusicUnavailable('malformed_response', 'QQ Music returned a different audio file.')
  await verifyCompleteFile(audioUrl, expectedSize)
  return {
    url: audioUrl.toString(),
    quality,
    headers: {},
    extension: format.extension,
    contentType: format.contentType,
    contentLength: expectedSize,
  }
}

function refusal(
  account: QqMusicCredentials,
  code: number | undefined,
  answeredUin: string | number | undefined,
  pay: { pay_play?: number; pay_month?: number } | undefined,
): MusicResourceUnavailableError {
  if (code !== NO_PERMISSION) {
    return qqMusicUnavailable('provider_unavailable', 'QQ Music did not authorize the complete song.', code)
  }
  const sessionAccepted = String(answeredUin ?? '').replace(/^o?0*/, '') === account.musicId
  const paid = pay?.pay_play === 1 || pay?.pay_month === 1
  const details: MusicAvailabilityProviderDetails = { sessionAccepted, paid }
  if (!sessionAccepted) {
    return qqMusicUnavailable(
      'provider_unavailable',
      'QQ Music did not accept the account session for playback.',
      code,
      details,
    )
  }
  if (paid) {
    return qqMusicUnavailable(
      'membership_required',
      'QQ Music refuses this paid song to an account without a membership, at every quality.',
      code,
      { ...details, accountRefusal: 'membership' },
    )
  }
  return qqMusicUnavailable(
    'region_restricted',
    "QQ Music refuses even its free songs to the account from this server's network.",
    code,
    { ...details, accountRefusal: 'region' },
  )
}

function qqMusicAudioUrl(path: string, base: string): URL | null {
  try {
    const url = new URL(path, base)
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.qqmusic.qq.com') ||
      url.username ||
      url.password ||
      url.port
    ) {
      return null
    }
    return url
  } catch {
    return null
  }
}

async function verifyCompleteFile(url: URL, expectedSize: number): Promise<void> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw qqMusicUnavailable('provider_error', 'The QQ Music audio server did not answer.')
  }
  await response.body?.cancel().catch(() => undefined)
  if (response.status === 403)
    throw qqMusicUnavailable('risk_control', 'The QQ Music audio server refused the request.', 403)
  if (response.status === 429)
    throw qqMusicUnavailable('rate_limited', 'The QQ Music audio server is receiving too many requests.', 429)
  const total =
    response.status === 206
      ? response.headers.get('Content-Range')?.match(/^bytes 0-0\/(\d+)$/)?.[1]
      : response.headers.get('Content-Length')
  if (!response.ok || Number(total) !== expectedSize) {
    throw qqMusicUnavailable('trial_only', 'QQ Music did not provide the complete song.')
  }
}

export async function checkQqMusicTracks(
  account: QqMusicCredentials | null,
  trackIds: string[],
): Promise<MusicTrackAvailabilityCheckResult> {
  const results: MusicTrackAvailabilityCheckResult['results'] = new Map()
  for (const trackId of new Set(trackIds)) {
    try {
      await resolveQqMusicTrack(account, { trackId, quality: 'standard' })
      results.set(trackId, { status: 'available', reason: null, providerCode: '200', providerDetails: {} })
    } catch (error) {
      if (!(error instanceof MusicResourceUnavailableError)) throw error
      const { reason, providerCode } = error.availability
      if (
        reason === 'authentication_required' ||
        reason === 'risk_control' ||
        reason === 'rate_limited' ||
        reason === 'provider_error'
      ) {
        return { results, interrupted: { reason, providerCode, message: error.message } }
      }
      results.set(trackId, error.availability)
    }
  }
  return { results, interrupted: null }
}
