import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { buildMediaKey } from '@shared/media-key'
import type { RequestActor } from '../ports'
import type { Deps } from './deps'
import { createRequest } from './requests'

type Selection = { q: string; source: string; id: string }

export async function selectIndexTrack(deps: Deps, input: Selection) {
  const results = await deps.musicIndex.search(input.q)
  const track = results.find(({ source, id }) => source === input.source && id === input.id)
  if (!track) throw new ResourceNotFoundError('The recording is no longer in the search results.')
  return track
}

export async function requestIndexTrack(deps: Deps, actor: RequestActor, input: Selection) {
  const track = await selectIndexTrack(deps, input)
  const source = await deps.musicSourcesRepo.findByPlatform(track.source)
  if (!source?.enabled || source.indexOrigin !== deps.musicIndex.url || source.status === 'reauth_required') {
    throw new ResourceConflictError('Connect and enable this music source before requesting a song.')
  }

  const mediaKey = buildMediaKey({ provider: track.source, resourceType: 'track', id: track.id })
  const known = await deps.songsRepo.findByMediaKey(mediaKey)
  const sourceTrackId =
    known?.id ??
    (
      await deps.songsRepo.record([
        {
          provider: track.source,
          externalId: track.id,
          title: track.title,
          artists: track.artists,
          durationMs: track.durationMs,
          coverUrl: null,
          album: null,
          originalAlbum: track.album ?? undefined,
        },
      ])
    )[0]
  return createRequest(deps, actor, { mediaKey: known?.mediaKey ?? mediaKey, sourceTrackId }, Date.now(), {
    marks: true,
  })
}
