import { ResourceNotFoundError } from '@server/kernel/errors'
import { joinSongAliases, type SongRecord } from '@server/modules/library'
import type { PlaylistRequests } from '@shared/types/requests'
import { RequestAlreadyOpenError, RequestQuotaExceededError } from '../errors'
import type { RequestActor } from '../ports'
import type { Deps } from './deps'
import { createRequest } from './requests'

export async function requestPlaylist(deps: Deps, actor: RequestActor, playlistId: string): Promise<PlaylistRequests> {
  const playlist = await deps.playlistsRepo.get(playlistId)
  if (!playlist || playlist.ownerUserId !== actor.userId) throw new ResourceNotFoundError('Playlist not found.')
  const wanted = new Map<string, { mediaKey: string; albumKey?: string; sourceTrackId: string }>()
  const songs = new Map<string, SongRecord>()
  for (const { song } of await deps.playlistsRepo.songs(playlistId)) {
    const { mediaKey } = song
    const { albumKey } = song.identity
    if (song.held || wanted.has(mediaKey)) continue
    wanted.set(mediaKey, { mediaKey, ...(albumKey ? { albumKey } : {}), sourceTrackId: song.id })
    songs.set(mediaKey, song)
  }
  const asked = await deps.requestsRepo.listForRequester(actor.userId, [...wanted.keys()])
  for (const request of asked) {
    const song = request.status === 'completed' && request.mediaKey ? songs.get(request.mediaKey) : undefined
    if (song && (await heldUnderAlias(deps, song))) wanted.delete(song.mediaKey)
  }
  const open = asked.filter((request) => request.status !== 'completed')
  const askedKeys = new Set(open.map((request) => request.mediaKey))
  const askedTracks = new Set(open.map((request) => request.sourceTrackId))
  const missing = [...wanted.values()].filter(
    (song) => !askedKeys.has(song.mediaKey) && !askedTracks.has(song.sourceTrackId),
  )
  let requested = 0
  let openElsewhere = 0
  for (const song of missing) {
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

async function heldUnderAlias(deps: Deps, song: SongRecord): Promise<boolean> {
  const { songKey, albumKey } = song.identity
  if (!songKey || !albumKey) return false
  const itemId = await joinSongAliases(deps, song.id, { songKey, albumKey })
  return itemId !== song.id && Boolean((await deps.songsRepo.get(itemId))?.held)
}
