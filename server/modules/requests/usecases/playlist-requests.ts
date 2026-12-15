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
  const wanted = new Map<string, { recordingKey: string; albumKey: string; sourceTrackId: string }>()
  for (const { song } of await deps.playlistsRepo.songs(playlistId)) {
    const { status, recordingKey, albumKey } = song.musicbrainz
    if (song.held || status !== 'matched' || !recordingKey || !albumKey || wanted.has(recordingKey)) continue
    wanted.set(recordingKey, { recordingKey, albumKey, sourceTrackId: song.id })
  }
  const asked = new Set(
    (await deps.requestsRepo.listForRequester(actor.userId, [...wanted.keys()])).map((request) => request.mediaKey),
  )
  const missing = [...wanted.values()].filter((song) => !asked.has(song.recordingKey))
  let requested = 0
  let openElsewhere = 0
  for (const song of missing.slice(0, SONGS_REQUESTED_PER_CALL)) {
    try {
      const created = await createRequest(deps, actor, {
        mediaKey: song.recordingKey,
        albumKey: song.albumKey,
        sourceTrackId: song.sourceTrackId,
      })
      requested += 1
      if (created.status === 'approved') {
        const now = Date.now()
        await deps.requestsRepo.setFulfilment(
          created.id,
          { fulfilment: null, fulfilmentMessage: null, lastSearchedAt: null, nextSearchAt: now },
          now,
        )
      }
    } catch (error) {
      if (error instanceof RequestQuotaExceededError && requested === 0) throw error
      if (error instanceof RequestQuotaExceededError) break
      if (!(error instanceof RequestAlreadyOpenError)) throw error
      openElsewhere += 1
    }
  }
  return { requested, remaining: missing.length - requested - openElsewhere }
}
