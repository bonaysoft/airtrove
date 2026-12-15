import { isSongListedBy, saveLibraryState } from '@server/modules/shelf'
import { getMediaKeyLibraryKind, musicRequestTarget, parseMediaKey } from '@shared/media-key'
import { RequestItemInvalidError } from '../errors'
import type { RequestRecord } from '../ports'
import type { Deps } from './deps'
import { type CreateRequestInput, createRequest, type RequestActor } from './requests'

export async function requestItem(deps: Deps, actor: RequestActor, input: CreateRequestInput): Promise<RequestRecord> {
  const created = await createRequest(deps, actor, await playlistRequestTarget(deps, actor, input))
  try {
    await markRequested(deps, actor.userId, created)
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'request.mark.failed',
        mediaKey: created.mediaKey,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  return created
}

async function playlistRequestTarget(deps: Deps, actor: RequestActor, input: CreateRequestInput) {
  const ref = parseMediaKey(input.mediaKey)
  if (ref?.resourceType !== 'track' || !deps.musicPlatforms.get(ref.provider)?.capabilities.includes('profiles')) {
    return input
  }
  const song = await deps.songsRepo.findByMediaKey(input.mediaKey)
  if (!song || !(await isSongListedBy(deps, actor.userId, song.id))) {
    throw new RequestItemInvalidError('This track is not in your music lists.')
  }
  const { status, recordingKey, albumKey } = song.musicbrainz
  if (status !== 'matched' || !recordingKey || !albumKey) {
    throw new RequestItemInvalidError('This track has not been matched to a recording.')
  }
  return { ...input, mediaKey: recordingKey, albumKey, sourceTrackId: song.id }
}

async function markRequested(deps: Deps, userId: string, request: RequestRecord): Promise<void> {
  const kind = musicRequestTarget(request.mediaKey) ? 'music' : getMediaKeyLibraryKind(request.mediaKey)
  if (!kind) return
  await saveLibraryState(deps, userId, { mediaKey: request.mediaKey, kind })
}
