import { rowsPerStatement } from '@server/db/client'
import { jfMediaItemExternalIds, jfMediaItems } from '@server/db/schema'
import { generateId, type ItemCard, makeSortTitle, normalizeMatchName } from '@tftt/airfin-core'
import type { MediaItemRow } from '@tftt/airfin-core/schema'
import { and, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { type CatalogItemType, type CatalogKey, type ExternalId, PROVIDERS } from '../domain/item-keys'
import type { CatalogNode, FilePlacement } from '../ports'
import { chunks, type Db, externalIdOf, liveItem } from './jf'

type Row = MediaItemRow
type Slot = { item: Row; recording: string | null }
type Placement = Omit<FilePlacement, 'mediaInfo'>

type ChildNeed = { parentId: string; type: 'Season' | 'Episode'; index: number }
type SlotNeed = { parentId: string; disc: number; track: number }

interface Needs {
  ids: Map<string, ExternalId>
  children: Map<string, ChildNeed>
  slots: Map<string, SlotNeed>
}

interface Held {
  ids: Map<string, Row | null>
  children: Map<string, Row | null>
  slots: Map<string, Slot | null>
}

interface Writes {
  items: Row[]
  ids: ExternalIdRow[]
  refreshed: Array<{ id: string; at: number }>
  adopted: Row[]
}

type ExternalIdRow = typeof jfMediaItemExternalIds.$inferInsert

const UNKNOWN = Symbol('unknown')
type Found<T> = T | typeof UNKNOWN

const ITEMS_PER_STATEMENT = rowsPerStatement(Object.keys(getTableColumns(jfMediaItems)).length)
const IDS_PER_INSERT = rowsPerStatement(Object.keys(getTableColumns(jfMediaItemExternalIds)).length)

const idKey = (id: ExternalId) => JSON.stringify([id.provider, id.externalId])
const childKey = (parentId: string, type: string, index: number) => `${parentId}\n${type}\n${index}`
const slotKey = (parentId: string, disc: number, track: number) => `${parentId}\n${disc}\n${track}`

export async function placeInCatalog(
  db: Db,
  placement: Placement,
  libraryId: string,
  prelude: BatchItem<'sqlite'>[] = [],
): Promise<Row[]> {
  try {
    return await attempt(db, placement, libraryId, prelude)
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    return attempt(db, placement, libraryId, prelude)
  }
}

async function attempt(db: Db, placement: Placement, libraryId: string, prelude: BatchItem<'sqlite'>[]) {
  const held: Held = { ids: new Map(), children: new Map(), slots: new Map() }
  const now = Date.now()
  const needs: Needs = { ids: new Map(), children: new Map(), slots: new Map() }
  for (const { key, externalIds, aliases } of [...placement.items, ...(placement.siblings ?? [])]) {
    const id = 'series' in key ? key.series : key
    needs.ids.set(idKey(id), id)
    for (const alias of [...(externalIds ?? []), ...(aliases ?? [])]) needs.ids.set(idKey(alias), alias)
  }
  await load(db, needs, held)

  while (true) {
    const planned = plan(placement, libraryId, held, now)
    if ('needs' in planned) {
      await load(db, planned.needs, held)
      continue
    }
    await write(db, planned.writes, prelude)
    return planned.placed
  }
}

function plan(
  placement: Placement,
  libraryId: string,
  held: Held,
  now: number,
): { needs: Needs } | { placed: Row[]; writes: Writes } {
  const needs: Needs = { ids: new Map(), children: new Map(), slots: new Map() }
  const writes: Writes = { items: [], ids: [], refreshed: [], adopted: [] }
  const created = new Set<string>()
  const ids = new Map<string, Row>()
  const children = new Map<string, Row>()
  const slots = new Map<string, Slot>()
  const patched = new Map<string, Row>()
  let incomplete = false

  const current = (row: Row | null) => (row ? (patched.get(row.id) ?? row) : null)
  const unknown = (): typeof UNKNOWN => {
    incomplete = true
    return UNKNOWN
  }
  const fail = (message: string): typeof UNKNOWN => {
    if (incomplete) return UNKNOWN
    throw new Error(message)
  }

  const claimOf = (id: ExternalId): Row | null => ids.get(idKey(id)) ?? held.ids.get(idKey(id)) ?? null

  const byId = (type: CatalogItemType, id: ExternalId, newScope = false): Found<Row | null> => {
    const key = idKey(id)
    if (!ids.has(key) && !held.ids.has(key) && !newScope) {
      needs.ids.set(key, id)
      return unknown()
    }
    const row = current(claimOf(id))
    return row?.type === type && row.deletedAt === null ? row : null
  }

  const child = (parentId: string, type: ChildNeed['type'], index: number): Found<Row | null> => {
    const key = childKey(parentId, type, index)
    const filed = children.get(key)
    if (filed || created.has(parentId)) return filed ?? null
    if (!held.children.has(key)) {
      needs.children.set(key, { parentId, type, index })
      return unknown()
    }
    return current(held.children.get(key) ?? null)
  }

  const slot = (parentId: string, disc: number, track: number): Found<Slot | null> => {
    const key = slotKey(parentId, disc, track)
    const filed = slots.get(key)
    if (filed || created.has(parentId)) return filed ?? null
    if (!held.slots.has(key)) {
      needs.slots.set(key, { parentId, disc, track })
      return unknown()
    }
    const taken = held.slots.get(key) ?? null
    return taken && { ...taken, item: current(taken.item) as Row }
  }

  const create = (values: Omit<Row, 'id' | 'addedAt' | 'refreshedAt' | 'createdAt' | 'updatedAt' | 'deletedAt'>) => {
    const row: Row = {
      id: generateId(),
      addedAt: null,
      refreshedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      ...values,
    }
    created.add(row.id)
    writes.items.push(row)
    if ((row.type === 'Season' || row.type === 'Episode') && row.parentId && row.indexNumber !== null)
      children.set(childKey(row.parentId, row.type, row.indexNumber), row)
    return row
  }

  const claim = (item: Row, id: ExternalId) => {
    ids.set(idKey(id), item)
    writes.ids.push({
      id: generateId(),
      itemId: item.id,
      provider: id.provider,
      externalId: id.externalId,
      createdAt: now,
      updatedAt: now,
    })
  }

  const claimUnusedIds = (item: Row, list: ExternalId[]) => {
    for (const id of list) if (!claimOf(id)) claim(item, id)
  }

  const createSeason = (series: Row, seasonNumber: number, card?: ItemCard) =>
    create({
      type: 'Season',
      libraryId: series.libraryId,
      parentId: series.id,
      rootId: series.id,
      indexNumber: seasonNumber,
      parentIndexNumber: null,
      ...cardColumns(
        card ?? {
          title: seasonNumber === 0 ? 'Specials' : `Season ${seasonNumber}`,
          year: series.year ?? undefined,
          details: defined({ posterPath: series.details.posterPath, backdropPath: series.details.backdropPath }),
        },
      ),
      sortTitle: pad(seasonNumber),
    })

  const adopt = (row: Row, parent: Found<Row | null>, node: CatalogNode, indexNumber?: number): Found<Row> => {
    const now = current(row) as Row
    if (now.libraryId !== null || (now.type !== 'Audio' && now.type !== 'MusicAlbum')) return now
    if (parent === UNKNOWN) return UNKNOWN
    let numbers: Pick<Row, 'indexNumber' | 'parentIndexNumber'> = {
      indexNumber: now.indexNumber,
      parentIndexNumber: now.parentIndexNumber,
    }
    if (now.type === 'Audio' && parent && indexNumber != null && node.parentIndexNumber != null) {
      const taken = slot(parent.id, node.parentIndexNumber, indexNumber)
      if (taken === UNKNOWN) return UNKNOWN
      if (!taken || taken.item.id === now.id) numbers = { indexNumber, parentIndexNumber: node.parentIndexNumber }
    }
    const card = node.card ? cardColumns(node.card) : null
    const next: Row = {
      ...now,
      ...(card
        ? {
            ...card,
            sortTitle: now.type === 'Audio' ? makeSortTitle(card.title) : card.sortTitle,
            details: { ...now.details, ...card.details },
          }
        : {}),
      ...numbers,
      libraryId,
      parentId: parent ? parent.id : now.parentId,
      rootId: parent ? (parent.rootId ?? parent.id) : now.rootId,
      updatedAt: Date.now(),
    }
    patched.set(row.id, next)
    writes.adopted.push(next)
    return next
  }

  const findOrCreate = (
    key: CatalogKey,
    node: CatalogNode,
    indexNumber: number | undefined,
    parent: Found<Row | null>,
    newScope: boolean,
  ): Found<Row> => {
    if (key.type === 'Season' || key.type === 'Episode') {
      const series = byId('Series', key.series)
      if (series === UNKNOWN) return UNKNOWN
      if (!series)
        return fail(
          `No series ${key.series.provider}:${key.series.externalId} to file the ${key.type.toLowerCase()} under`,
        )
      const season = child(series.id, 'Season', key.seasonNumber)
      if (season === UNKNOWN) return UNKNOWN
      if (key.type === 'Season') return season ?? createSeason(series, key.seasonNumber, node.card)
      const episode = season ? child(season.id, 'Episode', key.episodeNumber) : null
      if (episode === UNKNOWN) return UNKNOWN
      if (episode) return episode
      const parentSeason = season ?? createSeason(series, key.seasonNumber)
      const created = create({
        type: 'Episode',
        libraryId: series.libraryId,
        parentId: parentSeason.id,
        rootId: series.id,
        indexNumber: key.episodeNumber,
        parentIndexNumber: key.seasonNumber,
        ...cardColumns(node.card ?? { title: `Episode ${key.episodeNumber}` }),
        sortTitle: `${pad(key.seasonNumber)}-${pad(key.episodeNumber)}`,
      })
      claimUnusedIds(created, node.externalIds ?? [])
      return created
    }

    const existing = byId(key.type, key, newScope)
    if (existing === UNKNOWN) return UNKNOWN
    if (existing) {
      claimUnusedIds(existing, node.externalIds ?? [])
      return adopt(existing, parent, node, indexNumber)
    }
    for (const alias of node.aliases ?? []) {
      const merged = byId(key.type, alias)
      if (merged === UNKNOWN) return UNKNOWN
      if (merged) {
        claimUnusedIds(merged, [key, ...(node.externalIds ?? [])])
        return adopt(merged, parent, node, indexNumber)
      }
    }
    if (!node.card) return fail(`A new ${key.type} needs a card`)
    if (parent === UNKNOWN) return UNKNOWN
    if (claimOf(key)) return fail(`${key.provider}:${key.externalId} names an item of another type`)
    const item = create({
      type: key.type,
      libraryId,
      parentId: parent?.id ?? null,
      rootId: parent ? (parent.rootId ?? parent.id) : null,
      indexNumber: indexNumber ?? null,
      parentIndexNumber: node.parentIndexNumber ?? null,
      ...cardColumns(node.card),
    })
    claim(item, key)
    claimUnusedIds(item, node.externalIds ?? [])
    if (item.type === 'Audio' && item.indexNumber !== null && item.parentIndexNumber !== null && item.parentId) {
      const recording = [key, ...(node.externalIds ?? [])].find(
        (id) => id.provider === PROVIDERS.airmetaSong && claimOf(id)?.id === item.id,
      )
      slots.set(slotKey(item.parentId, item.parentIndexNumber, item.indexNumber), {
        item,
        recording: recording?.externalId ?? null,
      })
    }
    return item
  }

  const ensure = (node: CatalogNode, parent: Found<Row | null>): Found<Row> => {
    const numbered = node.key.type === 'Season' || node.key.type === 'Episode'
    let indexNumber = node.indexNumber
    let key = node.key
    let newScope = false
    if (key.type === 'Audio' && key.provider === PROVIDERS.airmetaAlbumTrack && parent) {
      const recording = node.externalIds?.find((id) => id.provider === PROVIDERS.airmetaSong)
      if (recording) {
        const existing = byId('Audio', recording)
        if (existing === UNKNOWN || parent === UNKNOWN) return UNKNOWN
        if (existing && (existing.parentId === parent.id || (existing.libraryId === null && existing.addedAt === null)))
          return adopt(existing, parent, node, indexNumber)
        key = { ...key, externalId: `${parent.id}/recording/${recording.externalId}` }
        newScope = created.has(parent.id)
        const named = byId('Audio', key, newScope)
        if (indexNumber != null && node.parentIndexNumber != null) {
          const taken = slot(parent.id, node.parentIndexNumber, indexNumber)
          if (taken === UNKNOWN) return UNKNOWN
          if (taken) {
            if (
              !taken.recording &&
              node.card &&
              normalizeMatchName(taken.item.title) === normalizeMatchName(node.card.title)
            )
              return taken.item
            indexNumber = undefined
          }
        }
        if (named === UNKNOWN) return UNKNOWN
      }
    }
    const item = findOrCreate(key, node, indexNumber, numbered ? null : parent, newScope)
    if (item === UNKNOWN) return UNKNOWN
    if (node.card && node.fresh && item.refreshedAt === null) {
      if (created.has(item.id)) {
        item.refreshedAt = item.createdAt
        return item
      }
      const refreshed = { ...item, refreshedAt: item.createdAt }
      patched.set(item.id, refreshed)
      writes.refreshed.push({ id: item.id, at: item.createdAt })
      return refreshed
    }
    return item
  }

  const placed: Found<Row>[] = []
  for (const node of placement.items) placed.push(ensure(node, placed.at(-1) ?? null))
  for (const sibling of placement.siblings ?? []) ensure(sibling, placed.at(-2) ?? null)
  if (needs.ids.size + needs.children.size + needs.slots.size > 0) return { needs }
  return { placed: placed as Row[], writes }
}

const listOf = (values: ReadonlyArray<string | number>) =>
  sql`(select value from json_each(${JSON.stringify([...new Set(values)])}))`

async function load(db: Db, needs: Needs, held: Held): Promise<void> {
  const queries: Array<() => { query: BatchItem<'sqlite'>; read: (rows: unknown[]) => void }> = []

  const byProvider = new Map<string, string[]>()
  for (const { provider, externalId } of needs.ids.values()) {
    const ids = byProvider.get(provider)
    if (ids) ids.push(externalId)
    else byProvider.set(provider, [externalId])
  }
  for (const [provider, externalIds] of byProvider) {
    queries.push(() => ({
      query: db
        .select({ item: jfMediaItems, externalId: jfMediaItemExternalIds.externalId })
        .from(jfMediaItemExternalIds)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaItemExternalIds.itemId))
        .where(
          and(
            eq(jfMediaItemExternalIds.provider, provider),
            inArray(jfMediaItemExternalIds.externalId, listOf(externalIds)),
            isNull(jfMediaItemExternalIds.deletedAt),
          ),
        ),
      read: (rows) => {
        const found = new Map((rows as Array<{ item: Row; externalId: string }>).map((row) => [row.externalId, row]))
        for (const externalId of externalIds)
          held.ids.set(idKey({ provider, externalId }), found.get(externalId)?.item ?? null)
      },
    }))
  }

  for (const type of ['Season', 'Episode'] as const) {
    const wanted = [...needs.children.entries()].filter(([, need]) => need.type === type)
    if (wanted.length === 0) continue
    queries.push(() => ({
      query: db
        .select()
        .from(jfMediaItems)
        .where(
          and(
            liveItem,
            eq(jfMediaItems.type, type),
            inArray(jfMediaItems.parentId, listOf(wanted.map(([, need]) => need.parentId))),
            inArray(jfMediaItems.indexNumber, listOf(wanted.map(([, need]) => need.index))),
          ),
        ),
      read: (rows) => {
        const found = new Map(
          (rows as Row[]).map((row) => [childKey(row.parentId as string, type, row.indexNumber as number), row]),
        )
        for (const [key] of wanted) held.children.set(key, found.get(key) ?? null)
      },
    }))
  }

  const slots = [...needs.slots.entries()]
  if (slots.length > 0) {
    queries.push(() => ({
      query: db
        .select({ item: jfMediaItems, recording: externalIdOf(jfMediaItems.id, PROVIDERS.airmetaSong) })
        .from(jfMediaItems)
        .where(
          and(
            liveItem,
            eq(jfMediaItems.type, 'Audio'),
            inArray(jfMediaItems.parentId, listOf(slots.map(([, need]) => need.parentId))),
            inArray(jfMediaItems.parentIndexNumber, listOf(slots.map(([, need]) => need.disc))),
            inArray(jfMediaItems.indexNumber, listOf(slots.map(([, need]) => need.track))),
          ),
        ),
      read: (rows) => {
        const found = new Map<string, Slot>()
        for (const row of rows as Slot[]) {
          const key = slotKey(
            row.item.parentId as string,
            row.item.parentIndexNumber as number,
            row.item.indexNumber as number,
          )
          if (!found.has(key)) found.set(key, row)
        }
        for (const [key] of slots) held.slots.set(key, found.get(key) ?? null)
      },
    }))
  }

  const built = queries.map((build) => build())
  const results = (await db.batch(built.map((entry) => entry.query) as [BatchItem<'sqlite'>])) as unknown[][]
  built.forEach((entry, index) => {
    entry.read(results[index] ?? [])
  })
}

async function write(db: Db, writes: Writes, prelude: BatchItem<'sqlite'>[]): Promise<void> {
  const statements: BatchItem<'sqlite'>[] = [
    ...prelude,
    ...chunks(writes.items, ITEMS_PER_STATEMENT).map((rows) => db.insert(jfMediaItems).values(rows)),
    ...chunks(writes.ids, IDS_PER_INSERT).map((rows) => db.insert(jfMediaItemExternalIds).values(rows)),
    ...writes.refreshed.map(({ id, at }) =>
      db.update(jfMediaItems).set({ refreshedAt: at }).where(eq(jfMediaItems.id, id)),
    ),
    ...writes.adopted.map(({ id, ...row }) => db.update(jfMediaItems).set(row).where(eq(jfMediaItems.id, id))),
  ]
  const [first, ...rest] = statements
  if (first) await db.batch([first, ...rest])
}

function isUniqueViolation(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    if (current.message.includes('UNIQUE constraint failed')) return true
  return false
}

function cardColumns(card: ItemCard) {
  return {
    title: card.title,
    sortTitle: card.sortTitle ?? makeSortTitle(card.title),
    year: card.year ?? (card.premiereDate ? Number(card.premiereDate.slice(0, 4)) : null),
    premiereDate: card.premiereDate ?? null,
    status: card.status ?? null,
    communityRating: card.communityRating ?? null,
    runtimeTicks: card.runtimeTicks ?? null,
    tmdbCollectionId: card.tmdbCollectionId ?? null,
    details: card.details ?? {},
  }
}

function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

function pad(n: number): string {
  return String(n).padStart(4, '0')
}
