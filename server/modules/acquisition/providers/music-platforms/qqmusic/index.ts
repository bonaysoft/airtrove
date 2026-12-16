import type { MusicPlatform } from '../../../ports'
import { directFetch, proxyFetch } from '../proxy-fetch'
import { qqMusicAuth, readQqMusicAccount } from './auth'
import { musicCredentials, type QqMusicConnection } from './client'
import { checkQqMusicTracks, resolveQqMusicTrack } from './resource'

export const qqMusicPlatform: MusicPlatform = {
  id: 'qqmusic',
  capabilities: ['download'],
  accountAuth: qqMusicAuth,
  acceptsProxy: true,
  open(value, options) {
    const connection: QqMusicConnection = {
      account: musicCredentials.safeParse(value).data ?? null,
      send: options?.proxy ? proxyFetch(options.proxy) : directFetch,
    }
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
