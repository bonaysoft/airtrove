import type { MusicPlatform, MusicPlatformSession } from '../../../ports'
import { neteaseAuth, readAccount } from './auth'
import { hasExpiredMusicMembership, type PlaybackAccountProblem, readPlaybackAccountProblem } from './client'
import { findProfile, getReleases, listPlaylists, listTracks } from './library'
import { checkTrackAvailability, resolveResource } from './resource'

export { encryptEapi, encryptXeapi } from './crypto'

export const neteaseMusicPlatform: MusicPlatform = {
  id: 'netease',
  capabilities: ['profiles', 'download'],
  accountAuth: neteaseAuth,
  open(account): MusicPlatformSession {
    const cookies = account === null ? [] : parseCredentials(account)
    let playbackAccount: Promise<PlaybackAccountProblem> | undefined
    const accountProblem = () => (playbackAccount ??= readPlaybackAccountProblem(cookies).catch(() => null))
    return {
      findProfile: (input) => findProfile(cookies, input),
      listPlaylists: (profileId) => listPlaylists(cookies, profileId),
      listTracks: (playlistId) => listTracks(cookies, playlistId),
      getReleases: (releaseIds) => getReleases(cookies, releaseIds),
      account: () => readAccount(cookies),
      membershipExpired: () => hasExpiredMusicMembership(cookies),
      checkTrackAvailability: (trackIds) => checkTrackAvailability(cookies, trackIds, accountProblem),
      resolve: (input) => resolveResource(cookies, input, accountProblem),
    }
  },
}

function parseCredentials(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('Netease account credentials are invalid.')
  }
  return value
}
