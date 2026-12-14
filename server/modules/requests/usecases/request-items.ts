import { saveLibraryState } from '@server/modules/shelf'
import { getMediaKeyLibraryKind, musicRequestTarget } from '@shared/media-key'
import type { RequestRecord } from '../ports'
import type { Deps } from './deps'
import { type CreateRequestInput, createRequest, type RequestActor } from './requests'

export async function requestItem(deps: Deps, actor: RequestActor, input: CreateRequestInput): Promise<RequestRecord> {
  const created = await createRequest(deps, actor, input)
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

async function markRequested(deps: Deps, userId: string, request: RequestRecord): Promise<void> {
  const kind = musicRequestTarget(request.mediaKey) ? 'music' : getMediaKeyLibraryKind(request.mediaKey)
  if (!kind) return
  await saveLibraryState(deps, userId, { mediaKey: request.mediaKey, kind })
}
