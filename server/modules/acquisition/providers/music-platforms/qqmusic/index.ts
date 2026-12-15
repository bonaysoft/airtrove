import type { MusicPlatform } from '../../../ports'
import { qqMusicAuth, readQqMusicAccount } from './auth'
import { musicCredentials } from './client'
import { checkQqMusicTracks, resolveQqMusicTrack } from './resource'

export const qqMusicPlatform: MusicPlatform = {
  id: 'qqmusic',
  capabilities: ['download'],
  accountAuth: qqMusicAuth,
  open(value) {
    const account = musicCredentials.safeParse(value).data ?? null
    return {
      findProfile: async () => [],
      listPlaylists: async () => [],
      listTracks: async () => [],
      getReleases: async () => [],
      account: () => readQqMusicAccount(account),
      checkTrackAvailability: (trackIds) => checkQqMusicTracks(account, trackIds),
      resolve: (input) => resolveQqMusicTrack(account, input),
    }
  },
}
