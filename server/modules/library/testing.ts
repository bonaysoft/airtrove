import {
  bookKey,
  type CatalogItemType,
  type CatalogKey,
  catalogKeyOf,
  type ExternalId,
  mediaKeyOfIds,
  sourceSongKeyOf,
} from './domain/item-keys'
import type { CatalogCard, CatalogItemView, CatalogNode, LibraryCatalog, LibraryFileRecord } from './ports'

interface MemoryItem {
  id: string
  type: CatalogItemType
  ids: ExternalId[]
  parentId: string | null
  indexNumber: number | null
  card: CatalogCard
  hasFile: boolean
}

export interface MemoryLibraryCatalog extends LibraryCatalog {
  items: Map<string, MemoryItem>
  hold(key: CatalogKey): Promise<string>
  put(key: CatalogKey, card?: CatalogCard): Promise<string>
}

export function createMemoryLibraryCatalog(): MemoryLibraryCatalog {
  const items = new Map<string, MemoryItem>()
  let next = 0

  const byId = (provider: string, externalId: string) =>
    [...items.values()].find((item) =>
      item.ids.some((id) => id.provider === provider && id.externalId === externalId),
    ) ?? null
  const child = (parentId: string, type: CatalogItemType, index: number) =>
    [...items.values()].find(
      (item) => item.parentId === parentId && item.type === type && item.indexNumber === index,
    ) ?? null
  const find = (key: CatalogKey): MemoryItem | null => {
    if (key.type === 'Season' || key.type === 'Episode') {
      const series = byId(key.series.provider, key.series.externalId)
      const season = series ? child(series.id, 'Season', key.seasonNumber) : null
      if (!season || key.type === 'Season') return season
      return child(season.id, 'Episode', key.episodeNumber)
    }
    const item = byId(key.provider, key.externalId)
    return item?.type === key.type ? item : null
  }
  const create = (type: CatalogItemType, values: Partial<MemoryItem>): MemoryItem => {
    next += 1
    const item: MemoryItem = {
      id: `item-${next}`,
      type,
      ids: [],
      parentId: null,
      indexNumber: null,
      card: { title: `${type} ${next}` },
      hasFile: false,
      ...values,
    }
    items.set(item.id, item)
    return item
  }
  const ensure = (node: CatalogNode, parent: MemoryItem | null): MemoryItem => {
    const { key: nodeKey } = node
    const merged =
      nodeKey.type === 'Season' || nodeKey.type === 'Episode'
        ? null
        : ((node.aliases ?? [])
            .map((alias) => find({ type: nodeKey.type, provider: alias.provider, externalId: alias.externalId }))
            .find((item) => item !== null) ?? null)
    const found = find(nodeKey) ?? merged
    if (found) {
      const keyIds = nodeKey.type === 'Season' || nodeKey.type === 'Episode' ? [] : [nodeKey]
      for (const id of [...keyIds, ...(node.externalIds ?? [])])
        if (!byId(id.provider, id.externalId)) found.ids.push({ provider: id.provider, externalId: id.externalId })
      return found
    }
    const { key } = node
    if (key.type === 'Season' || key.type === 'Episode') {
      const series = byId(key.series.provider, key.series.externalId)
      if (!series) throw new Error(`No series to file the ${key.type.toLowerCase()} under`)
      const season =
        child(series.id, 'Season', key.seasonNumber) ??
        create('Season', {
          parentId: series.id,
          indexNumber: key.seasonNumber,
          card: key.type === 'Season' && node.card ? node.card : { title: `Season ${key.seasonNumber}` },
        })
      if (key.type === 'Season') return season
      return create('Episode', {
        parentId: season.id,
        indexNumber: key.episodeNumber,
        card: node.card ?? { title: `Episode ${key.episodeNumber}` },
        ids: [...(node.externalIds ?? [])],
      })
    }
    if (!node.card) throw new Error(`A new ${key.type} needs a card`)
    return create(key.type, {
      parentId: parent?.id ?? null,
      indexNumber: node.indexNumber ?? null,
      card: node.card,
      ids: [{ provider: key.provider, externalId: key.externalId }, ...(node.externalIds ?? [])],
    })
  }
  const describePlacement: LibraryCatalog['describe'] = async (placement) => {
    const ids: string[] = []
    let parent: MemoryItem | null = null
    let holder: MemoryItem | null = null
    for (const node of placement.items) {
      parent = holder
      holder = ensure(node, holder)
      ids.push(holder.id)
    }
    if (!holder) throw new Error('A file needs an item to go under.')
    for (const sibling of placement.siblings ?? []) ensure(sibling, parent)
    return ids
  }
  const place = async (placement: Parameters<LibraryCatalog['describe']>[0]) =>
    (await describePlacement(placement)).at(-1) as string
  const isHeld = (item: MemoryItem): boolean => {
    if (item.hasFile) return true
    const children = [...items.values()].filter((candidate) => candidate.parentId === item.id)
    return children.length > 0 && children.every(isHeld)
  }
  const view = (item: MemoryItem): CatalogItemView => {
    const show = item.type === 'Season' && item.parentId ? items.get(item.parentId) : undefined
    const top = show ?? item
    const year = item.card.year ?? top.card.year
    return {
      id: item.id,
      type: item.type,
      mediaKey: mediaKeyOfIds(top.type, top.ids),
      seasonNumber: item.type === 'Season' ? item.indexNumber : null,
      title: top.card.title,
      year: year === undefined ? null : String(year),
      imageUrl: item.card.details?.posterPath ?? show?.card.details?.posterPath ?? null,
      creators: item.card.details?.creators ?? [],
    }
  }

  return {
    items,
    async hold(key) {
      const item = find(key) ?? ensure({ key, card: { title: 'Held' } }, null)
      item.hasFile = true
      return item.id
    },
    async put(key, card) {
      if (key.type === 'Season' || key.type === 'Episode') {
        const series = { type: 'Series' as const, ...key.series }
        return place({
          collection: 'tvshows',
          items: [
            { key: series, card: { title: 'Series' } },
            { key, card },
          ],
        })
      }
      return place({ collection: 'movies', items: [{ key, card: card ?? { title: key.type } }] })
    },
    describe: describePlacement,
    async file(placement, object) {
      const id = await place(placement)
      const item = items.get(id) as MemoryItem
      item.hasFile = true
      return {
        id: `file-${id}`,
        itemId: id,
        itemType: item.type,
        storageId: object.storageId,
        key: object.key,
        path: object.path,
        name: object.name,
        sizeBytes: object.sizeBytes,
        container: '',
        mediaInfo: placement.mediaInfo ?? null,
        createdAt: 0,
        updatedAt: 0,
      } satisfies LibraryFileRecord
    },
    async fileSubtitle() {},
    async removeFile() {
      return null
    },
    async getFile() {
      return null
    },
    async filesSharingObject() {
      return []
    },
    async filedPaths() {
      return new Set()
    },
    async filesOf() {
      return []
    },
    async markFileSeen() {},
    async holds(keys) {
      return keys.map((key) => {
        const item = find(key)
        return item ? isHeld(item) : false
      })
    },
    async knows(key) {
      return find(key) !== null
    },
    async find(key) {
      return find(key)?.id ?? null
    },
    async refreshCard(key, card) {
      const item = find(key)
      if (!item) return false
      const { externalIds, ...fields } = card
      item.card = { ...item.card, ...fields }
      for (const id of externalIds ?? []) if (!byId(id.provider, id.externalId)) item.ids.push({ ...id })
      return true
    },
    async views(ids) {
      return new Map(ids.flatMap((id) => (items.has(id) ? [[id, view(items.get(id) as MemoryItem)]] : [])))
    },
    async itemIdsOf(mediaKeys) {
      const found = new Map<string, string[]>()
      for (const mediaKey of mediaKeys) {
        const key = catalogKeyOf(mediaKey) ?? sourceSongKeyOf(mediaKey)
        if (!key) continue
        const audiobook = key.type === 'Book' ? bookKey(mediaKey, 'audiobook') : null
        const named = [find(key), audiobook ? find(audiobook) : null].filter((item): item is MemoryItem => !!item)
        const ids = named.flatMap((item) =>
          item.type === 'Series'
            ? [...items.values()]
                .filter((season) => season.parentId === item.id && season.type === 'Season')
                .map((season) => season.id)
            : [item.id],
        )
        if (ids.length > 0) found.set(mediaKey, ids)
      }
      return found
    },
    async holdsItems(ids) {
      return ids.map((id) => {
        const item = items.get(id)
        return item ? isHeld(item) : false
      })
    },
    async itemsByExternalIds(provider, externalIds) {
      const found = new Map<string, string>()
      for (const externalId of externalIds) {
        const item = byId(provider, externalId)
        if (item) found.set(externalId, item.id)
      }
      return found
    },
    async externalIdsOf(itemIds, providers) {
      const found = new Map<string, ExternalId[]>()
      const wanted = new Set(providers)
      for (const itemId of itemIds) {
        const item = items.get(itemId)
        if (!item) continue
        const ids = item.ids.filter((id) => wanted.has(id.provider)).map((id) => ({ ...id }))
        if (ids.length > 0) found.set(itemId, ids)
      }
      return found
    },
    async addExternalIds(itemId, ids) {
      const item = items.get(itemId)
      if (!item) return
      for (const id of ids) if (!byId(id.provider, id.externalId)) item.ids.push({ ...id })
    },
  }
}
