import { ResourceNotFoundError } from '@server/kernel/errors'
import type { PlaylistRequests } from '@shared/types/requests'
import { RequestAlreadyOpenError, RequestQuotaExceededError } from '../errors'
import type { RequestActor } from '../ports'
import type { Deps } from './deps'
import { createRequest } from './requests'

export const SONGS_REQUESTED_PER_CALL = 50

export async function requestPlaylist(deps: Deps, actor: RequestActor, playlistId: string): Promise<PlaylistRequests> {
  const playlist = await deps.playlistsRepo.get(playlistId)
  if (!playlist || playlist.ownerUserId !== actor.userId) throw new ResourceNotFoundError('Playlist not found.')
  const wanted = new Map<string, { mediaKey: string; albumKey?: string; sourceTrackId: string }>()
  const keys = new Set<string>()
  for (const { song } of await deps.playlistsRepo.songs(playlistId)) {
    const { songKey, albumKey } = song.identity
    const mediaKey = songKey ?? song.mediaKey
    if (song.held || wanted.has(mediaKey)) continue
    wanted.set(mediaKey, { mediaKey, ...(albumKey ? { albumKey } : {}), sourceTrackId: song.id })
    keys.add(mediaKey)
    keys.add(song.mediaKey)
  }
  const asked = await deps.requestsRepo.listForRequester(actor.userId, [...keys])
  const askedKeys = new Set(asked.map((request) => request.mediaKey))
  const askedTracks = new Set(asked.map((request) => request.sourceTrackId))
  const missing = [...wanted.values()].filter(
    (song) => !askedKeys.has(song.mediaKey) && !askedTracks.has(song.sourceTrackId),
  )
  let requested = 0
  let openElsewhere = 0
  for (const song of missing.slice(0, SONGS_REQUESTED_PER_CALL)) {
    try {
      await createRequest(deps, actor, song)
      requested += 1
    } catch (error) {
      if (error instanceof RequestQuotaExceededError && requested === 0) throw error
      if (error instanceof RequestQuotaExceededError) break
      if (!(error instanceof RequestAlreadyOpenError)) throw error
      openElsewhere += 1
    }
  }
  return { requested, remaining: missing.length - requested - openElsewhere }
}
