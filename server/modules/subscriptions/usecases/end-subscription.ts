import { PROVIDERS } from '@server/modules/library'
import {
  type RequestRecord,
  type RequestTarget,
  requestedItem,
  withdrawRequestsOfSubscription,
} from '@server/modules/requests'
import { parseTmdbMediaKey } from '@shared/media-key'
import { LIST_SEASON_NUMBER } from '../domain/imports'
import type { SubscriptionRecord } from '../ports'
import type { Deps } from './deps'

export async function endSubscription(
  deps: Deps,
  subscription: SubscriptionRecord,
  now = Date.now(),
): Promise<string[]> {
  const others = (await deps.subscriptionsRepo.listForUser(subscription.userId))
    .filter((other) => other.id !== subscription.id && other.action === 'request')
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  if (others.length > 0) await passOnRequests(deps, subscription, others, now)
  const withdrawn = await withdrawRequestsOfSubscription(deps, subscription.id, now)
  await deps.subscriptionsRepo.remove(subscription.id)
  return withdrawn
}

async function passOnRequests(
  deps: Deps,
  subscription: SubscriptionRecord,
  others: readonly SubscriptionRecord[],
  now: number,
) {
  const requests = await deps.requestsRepo.listOpenForSubscription(subscription.id)
  if (requests.length === 0) return
  const { byRequest, itemIds } = await requestItemIds(deps, requests)
  const handled = await deps.subscriptionsRepo.handledItems(itemIds)
  const wantedBy = new Map<string, Set<string>>()
  for (const row of handled) {
    if (row.state !== 'skipped' && row.state !== 'waiting') continue
    const wanted = wantedBy.get(row.subscriptionId) ?? new Set<string>()
    wanted.add(row.itemId)
    wantedBy.set(row.subscriptionId, wanted)
  }
  const moving = new Map<string, string[]>()
  for (const request of requests) {
    const ids = byRequest.get(request.id) ?? []
    const target = others.find((other) => ids.some((id) => wantedBy.get(other.id)?.has(id)))
    if (!target) continue
    moving.set(target.id, [...(moving.get(target.id) ?? []), request.id])
  }
  for (const [toSubscriptionId, requestIds] of moving) {
    await deps.requestsRepo.moveForSubscription(subscription.id, toSubscriptionId, requestIds, now)
  }
}

async function requestItemIds(deps: Deps, requests: readonly RequestRecord[]) {
  const byRequest = new Map<string, string[]>()
  const itemIds = new Set<string>()
  const seasonOneSeries = new Map<string, string>()
  for (const request of requests) {
    const ids: string[] = []
    if (request.itemId) ids.push(request.itemId)
    else {
      const named = requestedItem(deps.mediaKinds.request, targetOf(request))
      const found = named ? await deps.libraryCatalog.find(named.key) : null
      if (found) ids.push(found)
    }
    const tmdb = parseTmdbMediaKey(request.mediaKey)
    if (tmdb?.kind === 'tv' && request.seasonNumber === LIST_SEASON_NUMBER) {
      seasonOneSeries.set(request.id, String(tmdb.tmdbId))
    }
    byRequest.set(request.id, ids)
    for (const id of ids) itemIds.add(id)
  }
  if (seasonOneSeries.size > 0) {
    const series = await deps.libraryCatalog.itemsByExternalIds(PROVIDERS.tmdbTv, [
      ...new Set(seasonOneSeries.values()),
    ])
    for (const [requestId, tmdbId] of seasonOneSeries) {
      const seriesItemId = series.get(tmdbId)
      if (!seriesItemId) continue
      byRequest.get(requestId)?.push(seriesItemId)
      itemIds.add(seriesItemId)
    }
  }
  return { byRequest, itemIds: [...itemIds] }
}

function targetOf(request: RequestRecord): RequestTarget {
  return {
    mediaKey: request.mediaKey,
    ...(request.seasonNumber !== null ? { seasonNumber: request.seasonNumber } : {}),
    ...(request.bookFormat ? { bookFormat: request.bookFormat } : {}),
    ...(request.sourceTrackId ? { sourceTrackId: request.sourceTrackId } : {}),
  }
}
