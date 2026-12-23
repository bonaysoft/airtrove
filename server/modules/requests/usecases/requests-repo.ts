import type { CatalogItemView } from '@server/modules/library'
import { isRequestMetadataProblem } from '@shared/types/requests'
import { bookFormatOf, releaseGrade, requestKindOf, workTypeOf } from '../items'
import type { RequestAsked, RequestItems, RequestRecord, RequestRow, RequestRows, RequestsRepo } from '../ports'

export function createRequestsRepo(rows: RequestRows, items: RequestItems): RequestsRepo {
  const withItems = async (found: readonly RequestRow[]): Promise<RequestRecord[]> => {
    const views = await items.views(found.flatMap((row) => (row.itemId ? [row.itemId] : [])))
    return found.flatMap((row) => {
      const record = row.itemId ? toRecord(row, views.get(row.itemId)) : row.asked && askedRecord(row, row.asked)
      return record ? [record] : []
    })
  }
  const one = async (row: RequestRow | null) => (row ? ((await withItems([row]))[0] ?? null) : null)
  const worksOf = async (mediaKeys: readonly string[]) => ({
    itemIds: [...(await items.itemIdsOf(mediaKeys)).values()].flat(),
    mediaKeys,
  })

  return {
    create: async (input) => one(await rows.create(input)),
    get: async (id) => one(await rows.get(id)),
    findOpen: async (itemId) => one(await rows.findOpen(itemId)),
    findOpenAsked: async (workKey) => one(await rows.findOpenAsked(workKey)),
    describe: (id, itemId, now, nextSearchAt) => rows.describe(id, itemId, now, nextSearchAt),
    async completedForItem(itemId) {
      const completed = await rows.completedForItem(itemId)
      const removed = (await items.views([itemId])).get(itemId)
      if (removed?.type === 'AudioBook' && removed.mediaKey) {
        for (const id of [...(await items.itemIdsOf([removed.mediaKey])).values()].flat()) {
          if (id !== itemId) completed.push(...(await rows.completedForItem(id)))
        }
      }
      return withItems(completed)
    },
    async list(input) {
      const page = await rows.list(input)
      return { items: await withItems(page.items), total: page.total }
    },
    counts: (input) => rows.counts(input),
    transition: async (id, from, patch, now, options) => one(await rows.transition(id, from, patch, now, options)),
    setFulfilment: (id, patch, now, expectedUpdatedAt) => rows.setFulfilment(id, patch, now, expectedUpdatedAt),
    resumeFulfilment: (message, now, nextSearchAt) => rows.resumeFulfilment(message, now, nextSearchAt),
    withdrawForSubscription: (subscriptionId, now) => rows.withdrawForSubscription(subscriptionId, now),
    withdrawForMember: (userId, now) => rows.withdrawForMember(userId, now),
    moveItem: (fromItemId, toItemId, now) => rows.moveItem(fromItemId, toItemId, now),
    adoptForSubscription: (subscriptionId, requestIds, now) =>
      rows.adoptForSubscription(subscriptionId, requestIds, now),
    async listOpenForSubscription(subscriptionId) {
      return withItems(await rows.listOpenForSubscription(subscriptionId))
    },
    moveForSubscription: (fromSubscriptionId, toSubscriptionId, requestIds, now) =>
      rows.moveForSubscription(fromSubscriptionId, toSubscriptionId, requestIds, now),
    listDue: async (now, limit) => withItems(await rows.listDue(now, limit)),
    async listForRequester(requestedByUserId, mediaKeys, options) {
      if (mediaKeys.length === 0) return []
      return withItems(await rows.listForRequester(requestedByUserId, await worksOf(mediaKeys), options))
    },
    async listForItems(viewerUserId, mediaKeys) {
      if (mediaKeys.length === 0) return []
      return withItems(await rows.listForItems(viewerUserId, await worksOf(mediaKeys)))
    },
    async listOpenOfTypes(types) {
      return (await withItems(await rows.listOpen())).filter(
        (request) => request.itemId !== null && types.includes(request.itemType),
      )
    },
    listByDownloads: async (downloadIds) => withItems(await rows.listByDownloads(downloadIds)),
    listWithdrawnStillFetched: (limit) => rows.listWithdrawnStillFetched(limit),
    async listMadeSince(requestedByUserId, since) {
      const made = await rows.listMadeSince(requestedByUserId, since)
      const views = await items.views(made.flatMap((request) => (request.itemId ? [request.itemId] : [])))
      return made.flatMap((request) => {
        const type = request.itemId ? views.get(request.itemId)?.type : request.workKey && workTypeOf(request.workKey)
        const kind = type ? requestKindOf(type) : null
        return kind ? [{ kind, createdAt: request.createdAt }] : []
      })
    },
    countMadeSinceByUser: (since) => rows.countMadeSinceByUser(since),
    keptItems: (itemIds) => rows.keptItems(itemIds),
    withdraw: (id, requestedByUserId, now, statuses) => rows.withdraw(id, requestedByUserId, now, statuses),
  }
}

function askedRecord(row: RequestRow, asked: RequestAsked): RequestRecord | null {
  const itemType = workTypeOf(asked.workKey)
  const kind = itemType ? requestKindOf(itemType) : null
  if (!itemType || !kind) return null
  return {
    ...row,
    itemType,
    kind,
    mediaKey: asked.mediaKey,
    seasonNumber: asked.seasonNumber,
    bookFormat: asked.bookFormat,
    display: {
      title: row.status === 'rejected' && isRequestMetadataProblem(row.fulfilmentMessage) ? asked.mediaKey : '',
      year: null,
      imageUrl: null,
    },
    downloadId: null,
    release: null,
  }
}

function toRecord(row: RequestRow, item: CatalogItemView | undefined): RequestRecord | null {
  const kind = item ? requestKindOf(item.type) : null
  if (!item || !kind || !item.mediaKey) return null
  const { download } = row
  return {
    ...row,
    itemType: item.type,
    kind,
    mediaKey: item.mediaKey,
    seasonNumber: item.seasonNumber,
    bookFormat: bookFormatOf(item.type),
    display: {
      title:
        item.type === 'Audio' && item.creators.length > 0 ? `${item.title} · ${item.creators.join(', ')}` : item.title,
      year: item.type === 'Audio' ? null : item.year,
      imageUrl: item.imageUrl,
    },
    download,
    downloadId: download?.id ?? null,
    release: download?.title
      ? {
          title: download.title,
          indexerId: download.indexerId,
          grade: releaseGrade(kind, download.title),
        }
      : null,
  }
}
