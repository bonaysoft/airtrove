import { readBoundedBody } from '@server/kernel/bounded-body'
import {
  type MusicPlatform,
  type MusicPlatformAuth,
  type MusicPlatformSession,
  MusicResourceUnavailableError,
  type MusicTrackAvailabilityCheckResult,
  type MusicTrackAvailabilityResult,
  type ResolvedMusicResource,
} from '../../ports'
import { type MusicWebCredentials, musicWebCredentials, sessionCookies, webAccount } from './music-web-session'

type WebResolve = (
  account: MusicWebCredentials,
  trackId: string,
  durationMs?: number | null,
) => Promise<ResolvedMusicResource>

export function webMusicUnavailable(
  reason: NonNullable<MusicTrackAvailabilityResult['reason']>,
  message: string,
  code?: number,
) {
  return new MusicResourceUnavailableError(message, {
    status:
      reason === 'risk_control' ||
      reason === 'rate_limited' ||
      reason === 'provider_error' ||
      reason === 'malformed_response'
        ? 'unknown'
        : 'unavailable',
    reason,
    providerCode: code === undefined ? null : String(code),
    providerDetails: {},
  })
}

function interruptedHttp(provider: string, status: number) {
  if (status === 401)
    return webMusicUnavailable('authentication_required', `Sign in to the ${provider} account again.`, status)
  if (status === 403) return webMusicUnavailable('risk_control', `${provider} refused the request.`, status)
  if (status === 429) return webMusicUnavailable('rate_limited', `${provider} is receiving too many requests.`, status)
  return webMusicUnavailable('provider_error', `${provider} did not provide an answer.`, status)
}

export async function musicWebJson(
  url: URL,
  provider: string,
  origin: string,
  account?: MusicWebCredentials,
): Promise<unknown> {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Referer: `${origin}/`,
      ...(account && { Cookie: sessionCookies(account) }),
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!response) throw webMusicUnavailable('provider_error', `${provider} did not answer.`)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw interruptedHttp(provider, response.status)
  }
  try {
    return JSON.parse(new TextDecoder().decode(await readBoundedBody(response, 64 * 1024)))
  } catch {
    throw webMusicUnavailable('malformed_response', `${provider} returned an unexpected answer.`)
  }
}

export async function musicWebAudio(
  url: URL,
  provider: string,
  origin: string,
  lengthMatches: (length: number, sample: Uint8Array) => boolean,
  probeBytes = 1,
): Promise<ResolvedMusicResource> {
  const headers = { Referer: `${origin}/` }
  const response = await fetch(url, {
    headers: { ...headers, Range: `bytes=0-${probeBytes - 1}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!response) throw webMusicUnavailable('provider_error', `The ${provider} audio server did not answer.`)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw interruptedHttp(provider, response.status)
  }
  const length = Number(
    response.status === 206
      ? response.headers.get('Content-Range')?.match(/^bytes 0-\d+\/(\d+)$/)?.[1]
      : response.headers.get('Content-Length'),
  )
  const sample =
    probeBytes > 1 ? await readBoundedBody(response, probeBytes).catch(() => new Uint8Array()) : new Uint8Array()
  if (probeBytes === 1) await response.body?.cancel().catch(() => undefined)
  if (!Number.isSafeInteger(length) || length <= 0 || !lengthMatches(length, sample)) {
    throw webMusicUnavailable('trial_only', `${provider} did not provide the complete song.`)
  }
  const type = response.headers.get('Content-Type')?.split(';')[0]
  if (type !== 'audio/mpeg' && type !== 'audio/mp3' && type !== 'application/octet-stream') {
    throw webMusicUnavailable('malformed_response', `${provider} did not provide MP3 audio.`)
  }
  return {
    url: url.href,
    quality: 'standard',
    headers,
    extension: 'mp3',
    contentType: 'audio/mpeg',
    contentLength: length,
  }
}

export function musicWebAudioUrl(value: string, allowedDomains: readonly string[]): URL | null {
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !allowedDomains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    )
      return null
    return url
  } catch {
    return null
  }
}

export function musicWebPlatform(
  id: string,
  title: string,
  accountAuth: MusicPlatformAuth,
  resolveFull: WebResolve,
  readAccount = webAccount,
): MusicPlatform {
  return {
    id,
    capabilities: ['download'],
    accountAuth,
    open(value) {
      const credentials = musicWebCredentials.safeParse(value).data ?? null
      const resolve: MusicPlatformSession['resolve'] = async ({ trackId, quality, durationMs }) => {
        if (!credentials || !webAccount(credentials)) {
          throw webMusicUnavailable('authentication_required', `Sign in to the ${title} account again.`)
        }
        if (quality !== 'standard') {
          throw webMusicUnavailable('provider_unavailable', `${title} does not offer this download quality.`)
        }
        return resolveFull(credentials, trackId, durationMs)
      }
      return {
        findProfile: async () => [],
        listPlaylists: async () => [],
        listTracks: async () => [],
        getReleases: async () => [],
        account: async () => readAccount(credentials),
        checkTrackAvailability: async (trackIds) => {
          const results: MusicTrackAvailabilityCheckResult['results'] = new Map()
          for (const trackId of new Set(trackIds)) {
            try {
              await resolve({ trackId, quality: 'standard' })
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
        },
        resolve,
      }
    },
  }
}
