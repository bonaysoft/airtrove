import { isSongKeptBy } from '@server/modules/shelf'
import { parseMediaKey } from '@shared/media-key'
import { RequestItemInvalidError } from '../errors'
import type { RequestRecord } from '../ports'
import type { Deps } from './deps'
import { type CreateRequestInput, createRequest, type RequestActor } from './requests'

export async function requestItem(deps: Deps, actor: RequestActor, input: CreateRequestInput): Promise<RequestRecord> {
  return createRequest(deps, actor, await playlistRequestTarget(deps, actor, input), Date.now(), { marks: true })
}

async function playlistRequestTarget(deps: Deps, actor: RequestActor, input: CreateRequestInput) {
  const ref = parseMediaKey(input.mediaKey)
  if (ref?.resourceType !== 'track' || !deps.musicPlatforms.get(ref.provider)?.capabilities.includes('profiles')) {
    return input
  }
  const song = await deps.songsRepo.findByMediaKey(input.mediaKey)
  if (!song || !(await isSongKeptBy(deps, actor.userId, song.id))) {
    throw new RequestItemInvalidError('This track is not in your music lists.')
  }
  const { albumKey } = song.identity
  return { ...input, mediaKey: song.mediaKey, ...(albumKey ? { albumKey } : {}), sourceTrackId: song.id }
}
