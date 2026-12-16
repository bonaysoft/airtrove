import { rowsPerStatement } from '@server/db/client'
import { jfCustomListItems, jfCustomLists, jfMediaItems } from '@server/db/schema'
import type { CatalogEntries, SongsRepo } from '@server/modules/library'
import { generateId } from '@tftt/airfin-core'
import { and, asc, count, desc, eq, exists, inArray, isNull, not, or } from 'drizzle-orm'
import { AUDIO_ITEM_TYPES } from '../domain/collections'
import type { PlaylistEntryRecord, PlaylistRecord, PlaylistsRepo } from '../ports'
import { type Db, IDS_PER_STATEMENT, iso, itemByTmdbId, liveItem } from './jf'

type ListRow = typeof jfCustomLists.$inferSelect

const ENTRIES_PER_INSERT = rowsPerStatement(6)

const liveList = isNull(jfCustomLists.deletedAt)
const liveEntry = isNull(jfCustomListItems.deletedAt)

export function createPlaylistsRepo(db: Db, catalogEntries: CatalogEntries, songsRepo: SongsRepo): PlaylistsRepo {
  const entriesOf = async (listIds: string[]) => {
    const rows: Array<{ listId: string; entryId: string; itemId: string }> = []
    for (let start = 0; start < listIds.length; start += IDS_PER_STATEMENT) {
      rows.push(
        ...(await db
          .select({ listId: jfCustomListItems.listId, entryId: jfCustomListItems.id, itemId: jfMediaItems.id })
          .from(jfCustomListItems)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfCustomListItems.itemId))
          .where(
            and(
              inArray(jfCustomListItems.listId, listIds.slice(start, start + IDS_PER_STATEMENT)),
              liveEntry,
              liveItem,
            ),
          )
          .orderBy(asc(jfCustomListItems.position), asc(jfCustomListItems.createdAt))),
      )
    }
    const items = await catalogEntries.of(rows.map((row) => row.itemId))
    const byList = new Map<string, PlaylistEntryRecord[]>()
    for (const row of rows) {
      const item = items.get(row.itemId)
      if (!item) continue
      const entries = byList.get(row.listId) ?? []
      entries.push({ entryId: row.entryId, item })
      byList.set(row.listId, entries)
    }
    return byList
  }

  const touch = (id: string) => db.update(jfCustomLists).set({ updatedAt: Date.now() }).where(eq(jfCustomLists.id, id))

  const nextPosition = async (id: string) => {
    const [last] = await db
      .select({ position: jfCustomListItems.position })
      .from(jfCustomListItems)
      .where(and(eq(jfCustomListItems.listId, id), liveEntry))
      .orderBy(desc(jfCustomListItems.position))
      .limit(1)
    return last ? last.position + 1 : 0
  }

  const insertEntries = async (id: string, itemIds: readonly string[], from: number, now = Date.now()) => {
    const rows = itemIds.map((itemId, index) => ({
      id: generateId(),
      listId: id,
      itemId,
      position: from + index,
      createdAt: now,
      updatedAt: now,
    }))
    for (let start = 0; start < rows.length; start += ENTRIES_PER_INSERT) {
      await db.insert(jfCustomListItems).values(rows.slice(start, start + ENTRIES_PER_INSERT))
    }
  }

  return {
    async listVisible(userId, filter, window) {
      const holdsAudio = exists(
        db
          .select({ id: jfCustomListItems.id })
          .from(jfCustomListItems)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfCustomListItems.itemId))
          .where(
            and(
              eq(jfCustomListItems.listId, jfCustomLists.id),
              liveEntry,
              liveItem,
              inArray(jfMediaItems.type, [...AUDIO_ITEM_TYPES]),
            ),
          ),
      )
      const visible = and(
        eq(jfCustomLists.kind, 'Playlist'),
        or(eq(jfCustomLists.ownerUserId, userId), isNull(jfCustomLists.ownerUserId)),
        liveList,
        filter.kind === 'music' ? holdsAudio : filter.kind === 'video' ? not(holdsAudio) : undefined,
      )
      const [lists, [counted]] = await Promise.all([
        db
          .select()
          .from(jfCustomLists)
          .where(visible)
          .orderBy(
            ...(filter.orderBy === 'name asc'
              ? [asc(jfCustomLists.name), asc(jfCustomLists.id)]
              : [desc(jfCustomLists.updatedAt), asc(jfCustomLists.id)]),
          )
          .limit(window.limit)
          .offset(window.offset),
        db.select({ value: count() }).from(jfCustomLists).where(visible),
      ])
      const entries = await entriesOf(lists.map((list) => list.id))
      return {
        items: lists.map((list) => ({ ...toRecord(list), entries: entries.get(list.id) ?? [] })),
        total: counted?.value ?? 0,
      }
    },

    async get(id) {
      const [list] = await db
        .select()
        .from(jfCustomLists)
        .where(and(eq(jfCustomLists.id, id), eq(jfCustomLists.kind, 'Playlist'), liveList))
        .limit(1)
      if (!list) return null
      return { ...toRecord(list), entries: (await entriesOf([list.id])).get(list.id) ?? [] }
    },

    async create(input) {
      const id = generateId()
      const now = Date.now()
      const [list] = await db
        .insert(jfCustomLists)
        .values({
          id,
          kind: 'Playlist',
          ownerUserId: input.ownerUserId,
          name: input.name,
          source: 'manual',
          details: {},
          createdAt: now,
          updatedAt: now,
        })
        .returning()
      await insertEntries(id, input.itemIds, 0)
      return toRecord(list as ListRow)
    },

    async delete(id) {
      const now = Date.now()
      await db
        .update(jfCustomListItems)
        .set({ deletedAt: now })
        .where(and(eq(jfCustomListItems.listId, id), liveEntry))
      await db
        .update(jfCustomLists)
        .set({ deletedAt: now })
        .where(and(eq(jfCustomLists.id, id), eq(jfCustomLists.kind, 'Playlist'), liveList))
    },

    async append(id, itemIds) {
      await insertEntries(id, itemIds, await nextPosition(id))
      await touch(id)
    },

    async removeEntry(id, entryId) {
      const removed = await db
        .update(jfCustomListItems)
        .set({ deletedAt: Date.now() })
        .where(and(eq(jfCustomListItems.listId, id), eq(jfCustomListItems.id, entryId), liveEntry))
        .returning({ id: jfCustomListItems.id })
      if (removed.length > 0) await touch(id)
      return removed.length > 0
    },

    async reorder(id, entryIds) {
      const updates = entryIds.map((entryId, position) =>
        db
          .update(jfCustomListItems)
          .set({ position, updatedAt: Date.now() })
          .where(and(eq(jfCustomListItems.listId, id), eq(jfCustomListItems.id, entryId))),
      )
      const [first, ...rest] = [...updates, touch(id)]
      await db.batch([first as NonNullable<typeof first>, ...rest])
    },

    async rename(id, name) {
      await db.update(jfCustomLists).set({ name, updatedAt: Date.now() }).where(eq(jfCustomLists.id, id))
    },

    async setCover(id, coverUrl) {
      const [list] = await db
        .select({ details: jfCustomLists.details })
        .from(jfCustomLists)
        .where(and(eq(jfCustomLists.id, id), eq(jfCustomLists.kind, 'Playlist'), liveList))
        .limit(1)
      if (!list || (list.details.posterPath ?? null) === coverUrl) return
      const { posterPath: _replaced, ...details } = list.details
      await db
        .update(jfCustomLists)
        .set({ details: coverUrl ? { ...details, posterPath: coverUrl } : details, updatedAt: Date.now() })
        .where(eq(jfCustomLists.id, id))
    },

    async replace(id, itemIds) {
      const now = Date.now()
      await db
        .update(jfCustomListItems)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(jfCustomListItems.listId, id), liveEntry))
      await insertEntries(id, itemIds, 0, now)
      await touch(id)
    },

    async songs(id) {
      const rows = await db
        .select({
          entryId: jfCustomListItems.id,
          itemId: jfCustomListItems.itemId,
          addedAt: jfCustomListItems.createdAt,
        })
        .from(jfCustomListItems)
        .where(and(eq(jfCustomListItems.listId, id), liveEntry))
        .orderBy(asc(jfCustomListItems.position), asc(jfCustomListItems.createdAt))
      const songs = new Map((await songsRepo.list(rows.map((row) => row.itemId))).map((song) => [song.id, song]))
      return rows.flatMap((row) => {
        const song = songs.get(row.itemId)
        return song ? [{ entryId: row.entryId, song, addedAt: row.addedAt }] : []
      })
    },

    async listIds() {
      const rows = await db
        .select({ id: jfCustomLists.id })
        .from(jfCustomLists)
        .where(and(eq(jfCustomLists.kind, 'Playlist'), liveList))
      return rows.map((row) => row.id)
    },

    async holdsSong(userId, itemId) {
      const [found] = await db
        .select({ id: jfCustomListItems.id })
        .from(jfCustomListItems)
        .innerJoin(jfCustomLists, eq(jfCustomLists.id, jfCustomListItems.listId))
        .where(
          and(
            eq(jfCustomListItems.itemId, itemId),
            liveEntry,
            eq(jfCustomLists.kind, 'Playlist'),
            eq(jfCustomLists.ownerUserId, userId),
            liveList,
          ),
        )
        .limit(1)
      return Boolean(found)
    },

    async findTitleItems(title) {
      if (title.kind === 'movie') {
        const id = await itemByTmdbId(db, 'movie', title.tmdbId)
        return id ? [id] : []
      }
      const series = await itemByTmdbId(db, 'tv', title.tmdbId)
      if (!series) return []
      const episodes = await db
        .select({ id: jfMediaItems.id })
        .from(jfMediaItems)
        .where(
          and(
            eq(jfMediaItems.type, 'Episode'),
            eq(jfMediaItems.rootId, series),
            liveItem,
            ...(title.kind === 'episode'
              ? [
                  eq(jfMediaItems.parentIndexNumber, title.seasonNumber),
                  eq(jfMediaItems.indexNumber, title.episodeNumber),
                ]
              : []),
          ),
        )
        .orderBy(asc(jfMediaItems.parentIndexNumber), asc(jfMediaItems.indexNumber))
      return episodes.map((row) => row.id)
    },
  }
}

function toRecord(row: ListRow): PlaylistRecord {
  return {
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId,
    coverUrl: row.details.posterPath ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}
