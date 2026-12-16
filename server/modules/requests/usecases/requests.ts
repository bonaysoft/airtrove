import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceNotFoundError } from '@server/kernel/errors'
import { defineEvent } from '@server/modules/platform'
import { bookAuthorIdFromKey } from '@shared/book-address'
import { getMediaKeyLibraryKind, musicRequestTarget } from '@shared/media-key'
import { releaseCoversSeason } from '@shared/release-season'
import { REQUEST_KINDS, type RequestKind } from '@shared/types/common'
import type { OwnRequestPolicy, RequestListGroup, RequestStage, RequestStatus } from '@shared/types/requests'
import { QUOTA_WINDOW_MS, quotaVerdict } from '../domain/request-quota'
import {
  RequestAlreadyOpenError,
  RequestForbiddenError,
  RequestItemInvalidError,
  RequestQuotaExceededError,
  RequestSeasonMismatchError,
  RequestStateConflictError,
} from '../errors'
import { requestKindOf } from '../items'
import type { RequestActor, RequestRecord } from '../ports'
import type { Deps } from './deps'
import { type RequestTarget, requestedItem } from './kinds'
import { notifyRequest } from './notifications'

export type { RequestActor } from '../ports'
export {
  RequestAlreadyOpenError,
  RequestForbiddenError,
  RequestItemInvalidError,
  RequestQuotaExceededError,
  RequestSeasonMismatchError,
  RequestStateConflictError,
}

export interface CreateRequestInput extends RequestTarget {
  subscriptionId?: string
}

export function requestKind(mediaKey: string): RequestKind {
  if (bookAuthorIdFromKey(mediaKey)) throw new RequestItemInvalidError('An author is followed, not requested.')
  const target = musicRequestTarget(mediaKey)
  if (target === 'artist') throw new RequestItemInvalidError('An artist is followed, not requested.')
  const kind = target ? 'music' : getMediaKeyLibraryKind(mediaKey)
  if (!kind) throw new RequestItemInvalidError('This item cannot be requested.')
  return kind
}

export async function createRequest(
  deps: Deps,
  actor: RequestActor,
  input: CreateRequestInput,
  now = Date.now(),
): Promise<RequestRecord> {
  if (!input.sourceTrackId) requestKind(input.mediaKey)
  const named = requestedItem(deps.mediaKinds.request, input)
  if (!named) throw new RequestItemInvalidError('This item cannot be requested.')
  const kind = requestKindOf(named.key.type)
  if (!kind) throw new RequestItemInvalidError('This item cannot be requested.')
  const policy = actor.isAdmin ? null : await deps.userSettings.get(actor.userId, 'request_policy')
  if (policy) await assertWithinQuota(deps, actor.userId, kind, policy.weeklyQuotas[kind], now)
  if (musicRequestTarget(input.mediaKey) === 'song') {
    const equivalent = (await deps.libraryCatalog.itemIdsOf([input.mediaKey])).get(input.mediaKey) ?? []
    for (const itemId of equivalent) {
      const open = await deps.requestsRepo.findOpen(itemId)
      if (open) throw new RequestAlreadyOpenError('This item has already been requested.', open.id)
    }
  }
  const itemId = await named.kind.describeRequested(deps, input)
  const approved = actor.isAdmin || Boolean(policy?.autoApprove)
  const created = await deps.requestsRepo.create({
    id: generateUuidV7(),
    requestedByUserId: actor.userId,
    itemId,
    createdAt: now,
    status: approved ? 'approved' : 'pending',
    subscriptionId: input.subscriptionId ?? null,
    ...(input.sourceTrackId ? { sourceTrackId: input.sourceTrackId } : {}),
  })
  if (!created) {
    const open = await deps.requestsRepo.findOpen(itemId)
    throw new RequestAlreadyOpenError('This item has already been requested.', open?.id ?? null)
  }
  if (created.status === 'pending') await notifyRequest(deps, 'request-pending', created)
  else if (deps.requestFulfilmentQueue) {
    try {
      await deps.requestFulfilmentQueue.enqueue({
        requestId: created.id,
        ...(input.sourceTrackId ? { directSong: true } : {}),
      })
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'request.fulfilment.enqueue_failed',
          requestId: created.id,
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }
  }
  return created
}

export async function getOwnRequestPolicy(deps: Deps, actor: RequestActor, now: number): Promise<OwnRequestPolicy> {
  if (actor.isAdmin) return { autoApprove: true, weeklyQuotas: {} }
  const policy = await deps.userSettings.get(actor.userId, 'request_policy')
  if (!policy) return { autoApprove: false, weeklyQuotas: {} }
  const limited = REQUEST_KINDS.filter((kind) => policy.weeklyQuotas[kind] !== null)
  const made = limited.length ? await deps.requestsRepo.listMadeSince(actor.userId, now - QUOTA_WINDOW_MS) : []
  const weeklyQuotas: OwnRequestPolicy['weeklyQuotas'] = {}
  for (const kind of limited) {
    const limit = policy.weeklyQuotas[kind] as number
    const createdAts = made.filter((request) => request.kind === kind).map((request) => request.createdAt)
    const verdict = quotaVerdict(limit, createdAts, now)
    weeklyQuotas[kind] = verdict.allowed
      ? { limit, remaining: limit - createdAts.filter((at) => at > now - QUOTA_WINDOW_MS).length, retryAt: null }
      : { limit, remaining: 0, retryAt: verdict.retryAt === null ? null : new Date(verdict.retryAt).toISOString() }
  }
  return { autoApprove: policy.autoApprove, weeklyQuotas }
}

async function assertWithinQuota(
  deps: Deps,
  userId: string,
  kind: RequestKind,
  limit: number | null,
  now: number,
): Promise<void> {
  if (limit === null) return
  const made = await deps.requestsRepo.listMadeSince(userId, now - QUOTA_WINDOW_MS)
  const sameKind = made.filter((request) => request.kind === kind)
  const verdict = quotaVerdict(
    limit,
    sameKind.map((request) => request.createdAt),
    now,
  )
  if (!verdict.allowed) throw new RequestQuotaExceededError(kind, verdict.limit, verdict.retryAt)
}

export async function listRequests(
  deps: Deps,
  actor: RequestActor,
  input: {
    requestedByUserId?: string
    status?: RequestStatus
    group?: RequestListGroup
    page: number
    pageSize: number
  },
) {
  if (!actor.isAdmin && input.requestedByUserId && input.requestedByUserId !== actor.userId) {
    throw new RequestForbiddenError('You can only list your own requests.')
  }
  return deps.requestsRepo.list({
    ...input,
    requestedByUserId: actor.isAdmin ? input.requestedByUserId : actor.userId,
  })
}

export async function getRequest(deps: Deps, actor: RequestActor, id: string): Promise<RequestRecord> {
  const request = await deps.requestsRepo.get(id)
  if (!request || (!actor.isAdmin && request.requestedByUserId !== actor.userId)) {
    throw new ResourceNotFoundError('Request not found.')
  }
  return request
}

export const requestWithdrawn = defineEvent<{ requestId: string }>('request.withdrawn')

export async function withdrawRequestsOfSubscription(deps: Deps, subscriptionId: string, now = Date.now()) {
  const withdrawn = await deps.requestsRepo.withdrawForSubscription(subscriptionId, now)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
  return withdrawn
}

export async function withdrawRequestsOfMember(
  deps: Pick<Deps, 'requestsRepo' | 'events'>,
  removed: { userId: string },
  now = Date.now(),
): Promise<void> {
  const withdrawn = await deps.requestsRepo.withdrawForMember(removed.userId, now)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
}

export async function moveSongRequests(
  deps: Pick<Deps, 'requestsRepo' | 'events'>,
  merged: { fromItemId: string; toItemId: string },
  now = Date.now(),
): Promise<void> {
  const withdrawn = await deps.requestsRepo.moveItem(merged.fromItemId, merged.toItemId, now)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
}

const RETELL_LIMIT = 50

export async function retellWithdrawals(deps: Deps): Promise<number> {
  const withdrawn = await deps.requestsRepo.listWithdrawnStillFetched(RETELL_LIMIT)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
  return withdrawn.length
}

export async function withdrawRequest(deps: Deps, actor: RequestActor, id: string): Promise<void> {
  const request = await getRequest(deps, actor, id)
  if (request.requestedByUserId !== actor.userId) throw new RequestForbiddenError('Only the requester can withdraw it.')
  if (!isWithdrawable(request)) {
    throw new RequestStateConflictError('Only a request that is not downloading can be withdrawn.')
  }
  if (!(await deps.requestsRepo.withdraw(id, actor.userId, Date.now(), ['pending', 'approved']))) {
    throw new RequestStateConflictError('Only a request that is not downloading can be withdrawn.')
  }
  await deps.events.publish(requestWithdrawn({ requestId: id }))
}

export async function cancelRequest(
  deps: Deps,
  actor: RequestActor,
  id: string,
  cancelDownloads: (requestId: string) => Promise<unknown>,
): Promise<void> {
  const request = await getRequest(deps, actor, id)
  if (request.status !== 'approved' || !request.download) {
    throw new RequestStateConflictError('Only a downloading request can be cancelled.')
  }
  await cancelDownloads(request.id)
  if (!(await deps.requestsRepo.withdraw(id, request.requestedByUserId, Date.now(), ['approved']))) {
    throw new RequestStateConflictError('Only a downloading request can be cancelled.')
  }
  await deps.events.publish(requestWithdrawn({ requestId: id }))
}

const TERMINAL_DOWNLOAD = new Set(['completed', 'failed', 'canceled'])

function isWithdrawable(request: RequestRecord): boolean {
  if (request.status === 'pending') return true
  if (request.status !== 'approved') return false
  return !request.download || TERMINAL_DOWNLOAD.has(request.download.status)
}

export function requestStage(request: RequestRecord): RequestStage {
  if (request.status === 'pending' || request.status === 'rejected') return request.status
  const download = request.download
  if (download && !TERMINAL_DOWNLOAD.has(download.status)) return 'downloading'
  if (request.status === 'completed') return 'completed'
  if (download?.status === 'failed') return 'failed'
  if (request.fulfilment) return request.fulfilment
  return 'searching'
}

export function approveRequest(deps: Deps, actor: RequestActor, id: string): Promise<RequestRecord> {
  return decide(deps, actor, id, { status: 'approved' })
}

export function rejectRequest(
  deps: Deps,
  actor: RequestActor,
  id: string,
  reason: string | null,
): Promise<RequestRecord> {
  return decide(deps, actor, id, { status: 'rejected', rejectionReason: reason })
}

export async function assertRequestFulfillable(
  deps: Deps,
  actor: RequestActor,
  id: string,
  release: { mediaKey: string; title: string },
): Promise<RequestRecord> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can fulfil a request.')
  const request = await deps.requestsRepo.get(id)
  if (!request) throw new ResourceNotFoundError('Request not found.')
  if (request.status !== 'approved') throw new RequestStateConflictError('Only an approved request can be fulfilled.')
  if (requestStage(request) === 'downloading') {
    throw new RequestStateConflictError('The request is already downloading.')
  }
  if (request.mediaKey !== release.mediaKey)
    throw new RequestStateConflictError('The download is for a different item.')
  if (request.seasonNumber !== null && !releaseCoversSeason(release.title, request.seasonNumber)) {
    throw new RequestSeasonMismatchError(
      `The request is for season ${request.seasonNumber}, but the release "${release.title}" does not name that season.`,
    )
  }
  return request
}

async function decide(
  deps: Deps,
  actor: RequestActor,
  id: string,
  patch: { status: 'approved' | 'rejected'; rejectionReason?: string | null },
): Promise<RequestRecord> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can decide on a request.')
  const current = await deps.requestsRepo.get(id)
  if (!current) throw new ResourceNotFoundError('Request not found.')
  if (current.status === patch.status) return current
  if (current.status !== 'pending') throw new RequestStateConflictError('Only a pending request can be decided.')
  const updated = await deps.requestsRepo.transition(id, 'pending', patch, Date.now())
  if (!updated) throw new RequestStateConflictError('Only a pending request can be decided.')
  await notifyRequest(deps, updated.status === 'rejected' ? 'request-rejected' : 'request-approved', updated)
  return updated
}
