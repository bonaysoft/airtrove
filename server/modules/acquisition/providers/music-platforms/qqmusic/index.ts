import type { MusicPlatform } from '../../../ports'
import { qqMusicAuth, readQqMusicAccount } from './auth'
import { musicCredentials, qqMusicConnection } from './client'
import { checkQqMusicTracks, resolveQqMusicTrack } from './resource'

export const qqMusicPlatform: MusicPlatform = {
  id: 'qqmusic',
  capabilities: ['download'],
  accountAuth: qqMusicAuth,
  acceptsProxy: true,
  open(value, options) {
    const connection = qqMusicConnection(musicCredentials.safeParse(value).data ?? null, options?.proxy ?? null)
    return {
      findProfile: async () => [],
      listPlaylists: async () => [],
      listTracks: async () => [],
      getReleases: async () => [],
      account: () => readQqMusicAccount(connection),
      checkTrackAvailability: (trackIds) => checkQqMusicTracks(connection, trackIds),
      resolve: (input) => resolveQqMusicTrack(connection, input),
    }
  },
}
