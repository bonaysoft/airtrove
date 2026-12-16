import type { MusicPlaylist, MusicPlaylistTrack, MusicProfile, MusicProfileSource, MusicRelease } from '../../ports'
import { eapiRequest, neteaseError, weapiRequest } from './client'
import { toPlaylist, toProfile, toRelease, toTrack } from './mapper'
import type { NeteaseAlbum, NeteasePlaylist, NeteaseProfile, NeteaseSong } from './types'

export { encryptEapi, encryptWeapi } from './crypto'

const RELEASE_REQUEST_INTERVAL_MS = 250
const PROFILE_SEARCH_LIMIT = 10
const NETEASE_HOST = /^(?:[\w-]+\.)*music\.163\.com$/
const PROFILE_PATHS = ['/user/home', '/m/user']

export const neteaseProfiles: MusicProfileSource = { findProfile, listPlaylists, listTracks, getReleases }

type ProfileQuery = { type: 'user'; userId: string } | { type: 'nickname'; nickname: string }

export function parseProfileQuery(input: string): ProfileQuery | null {
  const value = input.trim()
  if (!value) return null
  if (/^\d+$/.test(value)) return { type: 'user', userId: value }
  const url = parseUrl(value)
  if (!url) return { type: 'nickname', nickname: value }
  if (!NETEASE_HOST.test(url.hostname)) return null
  const route = url.hash.startsWith('#/') ? new URL(url.hash.slice(1), url.origin) : url
  const userId = route.searchParams.get('id')
  return PROFILE_PATHS.includes(route.pathname) && userId && /^\d+$/.test(userId) ? { type: 'user', userId } : null
}

async function findProfile(input: string): Promise<MusicProfile[]> {
  const query = parseProfileQuery(input)
  if (!query) return []
  if (query.type === 'nickname') return searchProfiles(query.nickname)
  const body = await weapiRequest<{ code?: number; profile?: NeteaseProfile }>(
    `/weapi/v1/user/detail/${query.userId}`,
    {},
  )
  const profile = body.code === 200 ? toProfile(body.profile) : null
  return profile ? [profile] : []
}

function parseUrl(value: string): URL | null {
  if (!/^https?:\/\//i.test(value)) return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}

async function searchProfiles(nickname: string): Promise<MusicProfile[]> {
  const body = await eapiRequest<{ code?: number; message?: string; result?: { userprofiles?: NeteaseProfile[] } }>(
    '/api/cloudsearch/pc',
    { s: nickname, type: 1002, limit: PROFILE_SEARCH_LIMIT, offset: 0, total: true },
  )
  if (body.code !== undefined && body.code !== 200) throw new Error(neteaseError('Netease user search failed', body))
  return (body.result?.userprofiles ?? []).map(toProfile).filter((item) => item !== null)
}

async function listPlaylists(profileId: string): Promise<MusicPlaylist[]> {
  if (!/^\d+$/.test(profileId)) throw new Error('Netease profile id is invalid.')
  const playlists: MusicPlaylist[] = []
  for (let offset = 0; ; offset += 100) {
    const body = await weapiRequest<{ playlist?: NeteasePlaylist[]; more?: boolean }>('/weapi/user/playlist', {
      uid: profileId,
      limit: 100,
      offset,
      includeVideo: true,
    })
    const page = (body.playlist ?? []).map(toPlaylist).filter((item) => item !== null)
    playlists.push(...page)
    if (!body.more || page.length === 0) break
  }
  return playlists
}

async function listTracks(playlistId: string): Promise<MusicPlaylistTrack[]> {
  const detail = await weapiRequest<{ playlist?: { trackIds?: Array<{ id?: number }> } }>('/weapi/v6/playlist/detail', {
    id: playlistId,
    n: 100_000,
    s: 8,
  })
  const ids = (detail.playlist?.trackIds ?? []).flatMap((item) => (item.id ? [item.id] : []))
  const tracks: MusicPlaylistTrack[] = []
  for (let offset = 0; offset < ids.length; offset += 500) {
    const pageIds = ids.slice(offset, offset + 500)
    const body = await weapiRequest<{ songs?: NeteaseSong[] }>('/weapi/v3/song/detail', {
      c: JSON.stringify(pageIds.map((id) => ({ id }))),
    })
    tracks.push(...(body.songs ?? []).map(toTrack).filter((item) => item !== null))
  }
  return tracks
}

async function getReleases(releaseIds: string[]): Promise<MusicRelease[]> {
  const uniqueReleaseIds = [...new Set(releaseIds)]
  if (uniqueReleaseIds.some((id) => !/^\d+$/.test(id))) throw new Error('Netease release id is invalid.')
  const releases: MusicRelease[] = []
  for (const [index, releaseId] of uniqueReleaseIds.entries()) {
    const body = await weapiRequest<{ code?: number; message?: string; album?: NeteaseAlbum }>(
      `/weapi/v1/album/${releaseId}`,
      {},
    )
    if (body.code !== 200) throw new Error(neteaseError(`Netease failed to load release ${releaseId}`, body))
    const release = toRelease(body.album)
    if (!release || release.externalId !== releaseId) {
      throw new Error(`Netease release ${releaseId} response is incomplete.`)
    }
    releases.push(release)
    if (index < uniqueReleaseIds.length - 1) await delay(RELEASE_REQUEST_INTERVAL_MS)
  }
  return releases
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
