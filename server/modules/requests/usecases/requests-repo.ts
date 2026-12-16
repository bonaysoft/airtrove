import type { CatalogItemView } from '@server/modules/library'
import { bookFormatOf, releaseGrade, requestKindOf } from '../items'
import type { RequestItems, RequestRecord, RequestRow, RequestRows, RequestsRepo } from '../ports'

export function createRequestsRepo(rows: RequestRows, items: RequestItems): RequestsRepo {
  const withItems = async (found: readonly RequestRow[]): Promise<RequestRecord[]> => {
    const views = await items.views(found.map((row) => row.itemId))
    return found.flatMap((row) => {
      const record = toRecord(row, views.get(row.itemId))
      return record ? [record] : []
    })
  }
  const one = async (row: RequestRow | null) => (row ? ((await withItems([row]))[0] ?? null) : null)
  const itemIdsOf = async (mediaKeys: readonly string[]) => [...(await items.itemIdsOf(mediaKeys)).values()].flat()

  return {
    create: async (input) => one(await rows.create(input)),
    get: async (id) => one(await rows.get(id)),
    findOpen: async (itemId) => one(await rows.findOpen(itemId)),
    async completedForItem(itemId) {
      const completed = await rows.completedForItem(itemId)
      const removed = (await items.views([itemId])).get(itemId)
      if (removed?.type === 'AudioBook' && removed.mediaKey) {
        for (const id of await itemIdsOf([removed.mediaKey])) {
          if (id !== itemId) completed.push(...(await rows.completedForItem(id)))
        }
      }
      return withItems(completed)
    },
    async list(input) {
      const page = await rows.list(input)
      return { items: await withItems(page.items), total: page.total }
    },
    transition: async (id, from, patch, now) => one(await rows.transition(id, from, patch, now)),
    setFulfilment: (id, patch, now, expectedUpdatedAt) => rows.setFulfilment(id, patch, now, expectedUpdatedAt),
    withdrawForSubscription: (subscriptionId, now) => rows.withdrawForSubscription(subscriptionId, now),
    withdrawForMember: (userId, now) => rows.withdrawForMember(userId, now),
    moveItem: (fromItemId, toItemId, now) => rows.moveItem(fromItemId, toItemId, now),
    adoptForSubscription: (subscriptionId, requestIds, now) =>
      rows.adoptForSubscription(subscriptionId, requestIds, now),
    listDue: async (now, limit) => withItems(await rows.listDue(now, limit)),
    async listForRequester(requestedByUserId, mediaKeys, options) {
      const ids = await itemIdsOf(mediaKeys)
      return ids.length > 0 ? withItems(await rows.listForRequester(requestedByUserId, ids, options)) : []
    },
    async listForItems(viewerUserId, mediaKeys) {
      const ids = await itemIdsOf(mediaKeys)
      return ids.length > 0 ? withItems(await rows.listForItems(viewerUserId, ids)) : []
    },
    async listOpenOfTypes(types) {
      return (await withItems(await rows.listOpen())).filter((request) => types.includes(request.itemType))
    },
    listByDownloads: async (downloadIds) => withItems(await rows.listByDownloads(downloadIds)),
    listWithdrawnStillFetched: (limit) => rows.listWithdrawnStillFetched(limit),
    async listMadeSince(requestedByUserId, since) {
      const made = await rows.listMadeSince(requestedByUserId, since)
      const views = await items.views(made.map((request) => request.itemId))
      return made.flatMap((request) => {
        const view = views.get(request.itemId)
        const kind = view ? requestKindOf(view.type) : null
        return kind ? [{ kind, createdAt: request.createdAt }] : []
      })
    },
    countMadeSinceByUser: (since) => rows.countMadeSinceByUser(since),
    keptItems: (itemIds) => rows.keptItems(itemIds),
    withdraw: (id, requestedByUserId, now, statuses) => rows.withdraw(id, requestedByUserId, now, statuses),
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
