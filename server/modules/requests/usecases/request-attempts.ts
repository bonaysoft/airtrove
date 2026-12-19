import type { Env } from '@server/env'
import { ResourceNotFoundError } from '@server/kernel/errors'
import { findListedRelease, ingestChosenShare, listRequestIngestAttempts } from '@server/modules/acquisition'
import type { IngestMethod } from '@shared/ingest-plan'
import type { IngestAttempt } from '@shared/types/acquisition'
import { RequestForbiddenError } from '../errors'
import type { Deps } from './deps'
import { completeRequestOfTransferredFile } from './request-fulfilment'
import { assertRequestFulfillable, type RequestActor } from './requests'

export interface RequestAttemptInput {
  requestId: string
  releaseId: string
  storageId: string
  method: IngestMethod
}

// [spec: requests/manual-ingest-chosen-only]
export async function attemptRequestRelease(
  deps: Deps,
  env: Env,
  actor: RequestActor,
  idempotencyKey: string,
  input: RequestAttemptInput,
): Promise<IngestAttempt> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can fulfil a request.')
  const release = await findListedRelease(deps, actor.userId, input.releaseId)
  const known = await deps.requestsRepo.get(input.requestId)
  if (!known) throw new ResourceNotFoundError('Request not found.')
  const request = await assertRequestFulfillable(deps, actor, input.requestId, {
    mediaKey: known.mediaKey,
    title: release.title,
  })
  const attempt = await ingestChosenShare(deps, env, idempotencyKey, {
    release,
    storageId: input.storageId,
    method: input.method,
    mediaKey: request.mediaKey,
    requestId: request.id,
    forUserId: request.requestedByUserId,
  })
  if (attempt.kind === 'share') await completeRequestOfTransferredFile(deps, { downloadId: attempt.id })
  return attempt
}

// [spec: requests/manual-ingest-attempts]
export async function listRequestAttempts(
  deps: Deps,
  actor: RequestActor,
  requestId: string,
): Promise<IngestAttempt[]> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can read how a request was fulfilled.')
  const request = await deps.requestsRepo.get(requestId)
  if (!request) throw new ResourceNotFoundError('Request not found.')
  return listRequestIngestAttempts(deps, requestId)
}
