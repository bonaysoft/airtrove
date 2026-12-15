import { z } from 'zod'
import {
  musicWebAudio,
  musicWebAudioUrl,
  musicWebJson,
  musicWebPlatform,
  webMusicUnavailable,
} from '../music-web-platform'
import type { MusicWebCredentials } from '../music-web-session'
import { kugouAuth, readKugouAccount } from './auth'

const ORIGIN = 'https://www.kugou.com'
const NAME = 'Kugou'
const hashId = z.string().regex(/^[0-9A-F]{32}$/)
const playback = z.object({
  status: z.number().int(),
  err_code: z.number().int().optional(),
  data: z.unknown(),
})
const track = z.object({
  hash: z.string().regex(/^[0-9a-f]{32}$/i),
  play_url: z.string(),
  filesize: z.number().int().positive(),
  timelength: z.number().int().positive(),
  is_free_part: z.union([z.number(), z.boolean()]).optional(),
})

async function resolveKugou(account: MusicWebCredentials, trackId: string, durationMs?: number | null) {
  if (!hashId.safeParse(trackId).success)
    throw webMusicUnavailable('provider_unavailable', 'The Kugou file hash is invalid.')
  const address = new URL('https://wwwapi.kugou.com/yy/index.php')
  address.search = new URLSearchParams({ r: 'play/getdata', hash: trackId }).toString()
  const answer = playback.safeParse(await musicWebJson(address, NAME, ORIGIN, account))
  if (!answer.success) throw webMusicUnavailable('malformed_response', 'Kugou returned an unexpected song answer.')
  if (answer.data.status !== 1) {
    const code = answer.data.err_code
    throw webMusicUnavailable(
      code === 20010 ? 'risk_control' : 'provider_unavailable',
      'Kugou did not authorize a complete song file.',
      code,
    )
  }
  const song = track.safeParse(answer.data.data)
  if (!song.success || song.data.hash.toUpperCase() !== trackId) {
    throw webMusicUnavailable('malformed_response', 'Kugou did not confirm the requested song.')
  }
  const { play_url: media, filesize, timelength, is_free_part: preview } = song.data
  const matchesDuration = durationMs ? Math.abs(timelength - durationMs) <= 2_000 : preview === 0 || preview === false
  if (preview || !matchesDuration || filesize < timelength * 12) {
    throw webMusicUnavailable('trial_only', 'Kugou did not provide the complete song.')
  }
  const url = musicWebAudioUrl(media, ['kugou.com', 'kgimg.com'])
  if (!url) throw webMusicUnavailable('provider_unavailable', 'Kugou did not provide an HTTPS song file.')
  return musicWebAudio(url, NAME, ORIGIN, (length) => length === filesize)
}

export const kugouMusicPlatform = musicWebPlatform('kugou', NAME, kugouAuth, resolveKugou, readKugouAccount)
