import type { Env } from '@server/env'
import { ResourceUpstreamError } from '@server/kernel/errors'
import { z } from 'zod'
import {
  type ImportedMusicRelease,
  type MusicPlatform,
  type MusicPlatformSession,
  MusicResourceUnavailableError,
  type MusicTrackAvailabilityResult,
} from '../../ports'
import {
  availability,
  check,
  platformId,
  playlists,
  profile,
  release,
  resource,
  searchResults,
  sources,
  tracks,
} from './responses'

type Config = Pick<Env, 'MUSIC_INDEX_URL' | 'MUSIC_INDEX_KEY'>

function configuredOrigin(value: string | undefined) {
  let url: URL
  try {
    url = new URL(String(value))
  } catch {
    return null
  }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !local) return null
  return url.href === `${url.origin}/` ? url.origin : null
}

function transport(env: Config) {
  const url = configuredOrigin(env.MUSIC_INDEX_URL)
  const key = env.MUSIC_INDEX_KEY?.trim()
  async function request<T>(path: string, schema: z.ZodType<T>, data?: unknown): Promise<T> {
    if (!url || !key) throw new ResourceUpstreamError('Configure the music index URL and key on the server.')
    let response: Response
    try {
      response = await fetch(`${url}/v1/${path}`, {
        method: data === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new ResourceUpstreamError('The music index could not be reached.')
    }
    if (response.status === 409 && path.endsWith('/resolve')) {
      const refusal = z.object({ availability }).safeParse(await response.json().catch(() => undefined))
      if (refusal.success) {
        throw new MusicResourceUnavailableError(
          `The music index refused this track (${refusal.data.availability.reason}).`,
          refusal.data.availability,
        )
      }
    }
    if (!response.ok) {
      if (!response.bodyUsed) await response.body?.cancel()
      throw new ResourceUpstreamError(`Music index returned HTTP ${response.status}.`)
    }
    const result = schema.safeParse(await response.json().catch(() => undefined))
    if (!result.success) throw new ResourceUpstreamError('The music index returned an invalid response.')
    return result.data
  }
  return { url, configured: Boolean(url && key), request }
}

export function musicIndex(env: Config) {
  const { url, configured, request } = transport(env)
  return {
    url,
    configured,
    async sources() {
      return (await request('sources', sources)).sources
    },
    async importAccount(id: string, account: unknown, proxy?: string) {
      const platform = platformId.parse(id)
      return (await request(`${platform}/import`, z.object({ account: profile }), { account, proxy })).account
    },
    async search(q: string) {
      return (await request(`search?q=${encodeURIComponent(q)}`, searchResults)).items
    },
  }
}

function* batches(ids: string[], size: number) {
  for (let offset = 0; offset < ids.length; offset += size) yield ids.slice(offset, offset + size)
}

export function createMusicPlatformRegistry(env: Config): ReadonlyMap<string, MusicPlatform> {
  const { url, request } = transport(env)
  const platforms = new Map<string, MusicPlatform>()
  for (const id of platformId.options) {
    platforms.set(id, {
      id,
      capabilities: id === 'netease' ? ['profiles', 'download'] : ['download'],
      open(expected): MusicPlatformSession {
        let identity: Promise<void> | undefined
        async function confirmAccount() {
          const source = (await request('sources', sources)).sources.find((source) => source.id === id)
          if (!expected || !source?.connected || source.profile?.externalAccountId !== expected.externalAccountId)
            throw new ResourceUpstreamError('Check the connected account at the music index.')
        }
        return {
          findProfile: (input) => request(`${id}/profiles`, profile.array(), { input }),
          listPlaylists: (profileId) => request(`${id}/playlists`, playlists, { profileId }),
          listTracks: (playlistId) => request(`${id}/tracks`, tracks, { playlistId }),
          async getReleases(ids) {
            const albums: ImportedMusicRelease[] = []
            for (const releaseIds of batches(ids, 20)) {
              albums.push(...(await request(`${id}/releases`, release.array(), { releaseIds })))
            }
            return albums
          },
          async account() {
            const current = await request(`${id}/account`, profile.nullable(), {})
            return current?.externalAccountId === expected?.externalAccountId ? current : null
          },
          membershipExpired: () => request(`${id}/membership`, z.boolean(), {}),
          async checkTrackAvailability(ids) {
            identity ??= confirmAccount()
            await identity
            const results = new Map<string, MusicTrackAvailabilityResult>()
            for (const trackIds of batches(ids, id === 'netease' ? 100 : 5)) {
              const page = await request(`${id}/availability`, check, { trackIds })
              for (const [key, value] of Object.entries(page.results)) results.set(key, value)
              const { interrupted } = page
              if (interrupted)
                return {
                  results,
                  interrupted: { ...interrupted, message: `Music index check interrupted (${interrupted.reason}).` },
                }
            }
            return { results, interrupted: null }
          },
          async resolve(input) {
            identity ??= confirmAccount()
            await identity
            const answer = await request(`${id}/resolve`, resource, input)
            const ticket = new URL(answer.url)
            if (!/^\/dl\/[a-zA-Z0-9_.-]+$/.test(ticket.pathname) || ticket.href !== `${url}${ticket.pathname}`)
              throw new ResourceUpstreamError('The music index returned an untrusted download link.')
            return answer
          },
        }
      },
    })
  }
  return platforms
}
