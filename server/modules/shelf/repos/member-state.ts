import { jfMediaItemExternalIds, jfMediaItems, jfUserPlayback } from '@server/db/schema'
import {
  type BookPlace,
  type CardDetails,
  MARKED_WORK_TYPES,
  type MarkedWorkType,
  PROVIDERS,
  WORK_KEY_PROVIDERS,
  workMediaKey,
} from '@server/modules/library'
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import type { ItemMark, MarkedWork, MarkedWorksFilter, MemberStateRepo } from '../ports'
import { type Db, IDS_PER_STATEMENT, liveItem } from './jf'

const live = isNull(jfUserPlayback.deletedAt)
const KEY_PROVIDERS = [...new Set(Object.values(WORK_KEY_PROVIDERS).flat())]

const keyIdOf = sql<
  string | null
>`(select ${jfMediaItemExternalIds.provider} || char(9) || ${jfMediaItemExternalIds.externalId}
  from ${jfMediaItemExternalIds}
  where ${jfMediaItemExternalIds.itemId} = ${jfMediaItems.id}
    and ${jfMediaItemExternalIds.deletedAt} is null
    and ${jfMediaItemExternalIds.provider} in (${sql.join(
      KEY_PROVIDERS.map((provider) => sql`${provider}`),
      sql`, `,
    )})
  order by ${jfMediaItemExternalIds.createdAt}, ${jfMediaItemExternalIds.id} limit 1)`

const rowOf = (userId: string) =>
  and(eq(jfUserPlayback.itemId, jfMediaItems.id), eq(jfUserPlayback.userId, userId), live) as SQL

const episode = alias(jfMediaItems, 'episode')
const episodeRow = alias(jfUserPlayback, 'episode_row')
const episodeTable = sql`${jfMediaItems} as ${episode}`
const episodeRowTable = sql`${jfUserPlayback} as ${episodeRow}`

const episodeRowsOf = (userId: string) => sql`from ${episodeTable} join ${episodeRowTable}
    on ${episodeRow.itemId} = ${episode.id} and ${episodeRow.userId} = ${userId} and ${episodeRow.deletedAt} is null
  where ${episode.rootId} = ${jfMediaItems.id} and ${episode.type} = 'Episode'
    and ${episode.deletedAt} is null and ${episode.addedAt} is not null`

const everyEpisodePlayed = (userId: string) => sql`(${jfMediaItems.type} = 'Series'
  and exists (select 1 from ${episodeTable} where ${episode.rootId} = ${jfMediaItems.id} and ${episode.type} = 'Episode'
    and ${episode.deletedAt} is null and ${episode.addedAt} is not null)
  and not exists (select 1 from ${episodeTable} where ${episode.rootId} = ${jfMediaItems.id} and ${episode.type} = 'Episode'
    and ${episode.deletedAt} is null and ${episode.addedAt} is not null
    and not exists (select 1 from ${jfUserPlayback} as ${sql.raw('"played"')} where "played"."item_id" = ${episode.id}
      and "played"."user_id" = ${userId} and "played"."deleted_at" is null and "played"."is_played" = 1)))`

const marksOf = (userId: string) => {
  const played = sql<number>`(coalesce(${jfUserPlayback.isPlayed}, 0) = 1 or ${everyEpisodePlayed(userId)})`
  const lastEpisode = sql`(select max(coalesce(${episodeRow.lastPlayedAt}, ${episodeRow.updatedAt})) ${episodeRowsOf(userId)})`
  const playedAt = sql<number | null>`case when ${played} then coalesce(
    case when ${jfUserPlayback.isPlayed} = 1 then coalesce(${jfUserPlayback.lastPlayedAt}, ${jfUserPlayback.updatedAt}) end,
    ${lastEpisode}) end`
  return {
    favoritedAt: jfUserPlayback.favoritedAt,
    played,
    playedAt,
    updatedAt: sql<number>`coalesce(${jfUserPlayback.updatedAt}, ${lastEpisode})`,
  }
}

export function createMemberStateRepo(db: Db): MemberStateRepo {
  return {
    async listMarked(userId, filter, page) {
      const marks = marksOf(userId)
      const where = markedWhere(userId, filter, marks)
      const [{ value: total } = { value: 0 }] = await db
        .select({ value: count() })
        .from(jfMediaItems)
        .leftJoin(jfUserPlayback, rowOf(userId))
        .where(where)
      const direction = filter.orderBy?.endsWith('asc') ? asc : desc
      const column = filter.orderBy?.startsWith('savedAt')
        ? marks.favoritedAt
        : filter.orderBy?.startsWith('watchedAt')
          ? marks.playedAt
          : marks.updatedAt
      const query = db
        .select({
          itemId: jfMediaItems.id,
          type: jfMediaItems.type,
          keyId: keyIdOf,
          title: jfMediaItems.title,
          year: jfMediaItems.year,
          communityRating: jfMediaItems.communityRating,
          details: jfMediaItems.details,
          addedAt: jfMediaItems.addedAt,
          favoritedAt: marks.favoritedAt,
          playedAt: marks.playedAt,
          updatedAt: marks.updatedAt,
        })
        .from(jfMediaItems)
        .leftJoin(jfUserPlayback, rowOf(userId))
        .where(where)
        .orderBy(direction(column), asc(jfMediaItems.id))
      const rows = page ? await query.limit(page.limit).offset(page.offset) : await query
      return {
        total,
        rows: rows.flatMap((row): MarkedWork[] => {
          const type = row.type as MarkedWorkType
          const [provider, externalId] = row.keyId?.split('\t') ?? []
          const mediaKey = provider && externalId ? workMediaKey(type, { provider, externalId }) : null
          if (!mediaKey) return []
          const tmdbId = type === 'Movie' || type === 'Series' ? Number(externalId) : null
          return [
            {
              itemId: row.itemId,
              type,
              mediaKey,
              title: row.title,
              year: row.year,
              posterPath: row.details.posterPath ?? null,
              tmdbId,
              creators: row.details.creators ?? [],
              details: row.details as CardDetails,
              communityRating: row.communityRating,
              held: row.addedAt !== null,
              favoritedAt: row.favoritedAt,
              playedAt: row.playedAt === null ? null : Number(row.playedAt),
              updatedAt: Number(row.updatedAt),
            },
          ]
        }),
      }
    },

    async marksOf(userId, itemIds) {
      const marks = marksOf(userId)
      const found = new Map<string, ItemMark>()
      for (let start = 0; start < itemIds.length; start += IDS_PER_STATEMENT) {
        const rows = await db
          .select({ itemId: jfMediaItems.id, ...marks })
          .from(jfMediaItems)
          .leftJoin(jfUserPlayback, rowOf(userId))
          .where(
            and(
              inArray(jfMediaItems.id, itemIds.slice(start, start + IDS_PER_STATEMENT)),
              or(isNotNull(marks.favoritedAt), sql`${marks.played}`),
            ),
          )
        for (const row of rows) {
          found.set(row.itemId, {
            favoritedAt: row.favoritedAt,
            playedAt: row.playedAt === null ? null : Number(row.playedAt),
            updatedAt: Number(row.updatedAt),
          })
        }
      }
      return found
    },

    async setFavorite(userId, itemId, favoritedAt, now) {
      await db
        .insert(jfUserPlayback)
        .values({ userId, itemId, favoritedAt, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [jfUserPlayback.userId, jfUserPlayback.itemId],
          set: { favoritedAt, updatedAt: now, deletedAt: null },
        })
    },

    async favoriteSongs(userId, window) {
      const favorite = and(
        eq(jfUserPlayback.userId, userId),
        live,
        isNotNull(jfUserPlayback.favoritedAt),
        eq(jfMediaItems.type, 'Audio'),
        liveItem,
      )
      const query = db
        .select({ itemId: jfUserPlayback.itemId, favoritedAt: jfUserPlayback.favoritedAt })
        .from(jfUserPlayback)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfUserPlayback.itemId))
        .where(favorite)
        .orderBy(desc(jfUserPlayback.favoritedAt), asc(jfUserPlayback.itemId))
      const [rows, [counted]] = await Promise.all([
        window ? query.limit(window.limit).offset(window.offset) : query,
        db
          .select({ value: count() })
          .from(jfUserPlayback)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfUserPlayback.itemId))
          .where(favorite),
      ])
      return {
        rows: rows.map((row) => ({ itemId: row.itemId, favoritedAt: row.favoritedAt as number })),
        total: counted?.value ?? 0,
      }
    },

    async listMarkedTitles() {
      const rows = await db
        .selectDistinct({ type: jfMediaItems.type, keyId: keyIdOf })
        .from(jfUserPlayback)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfUserPlayback.itemId))
        .where(and(live, liveItem, marked, inArray(jfMediaItems.type, ['Movie', 'Series'])))
      return rows.flatMap((row): Array<{ kind: 'movie' | 'tv'; tmdbId: number }> => {
        const [provider, externalId] = row.keyId?.split('\t') ?? []
        const tmdbId = Number(externalId)
        if (!Number.isInteger(tmdbId)) return []
        if (provider === PROVIDERS.tmdbMovie) return [{ kind: 'movie', tmdbId }]
        if (provider === PROVIDERS.tmdbTv) return [{ kind: 'tv', tmdbId }]
        return []
      })
    },

    async placesOf(userId, itemIds) {
      const places = new Map<string, BookPlace & { updatedAt: number }>()
      for (let start = 0; start < itemIds.length; start += IDS_PER_STATEMENT) {
        const rows = await db
          .select({
            itemId: jfUserPlayback.itemId,
            textPosition: jfUserPlayback.textPosition,
            updatedAt: jfUserPlayback.updatedAt,
          })
          .from(jfUserPlayback)
          .where(
            and(
              eq(jfUserPlayback.userId, userId),
              inArray(jfUserPlayback.itemId, itemIds.slice(start, start + IDS_PER_STATEMENT)),
              live,
              isNotNull(jfUserPlayback.textPosition),
            ),
          )
        for (const row of rows) {
          const place = readPlace(row.textPosition)
          if (place) places.set(row.itemId, { ...place, updatedAt: row.updatedAt })
        }
      }
      return places
    },

    async savePlace(userId, itemId, place, finished, now) {
      const seconds = Number(place.location)
      const positionTicks = Number.isFinite(seconds) && !place.location.includes(':') ? Math.round(seconds * 1e7) : 0
      const values = {
        textPosition: JSON.stringify(place),
        positionTicks,
        isPlayed: finished,
        lastPlayedAt: now,
        updatedAt: now,
      }
      await db
        .insert(jfUserPlayback)
        .values({ userId, itemId, ...values, createdAt: now })
        .onConflictDoUpdate({
          target: [jfUserPlayback.userId, jfUserPlayback.itemId],
          set: { ...values, deletedAt: null },
        })
    },
  }
}

const marked = or(isNotNull(jfUserPlayback.favoritedAt), eq(jfUserPlayback.isPlayed, true)) as SQL

const touchedBy = (userId: string) => sql`${jfMediaItems.id} in (
  select ${jfUserPlayback.itemId} from ${jfUserPlayback}
    where ${jfUserPlayback.userId} = ${userId} and ${jfUserPlayback.deletedAt} is null
  union
  select ${episode.rootId} from ${jfUserPlayback} join ${episodeTable} on ${episode.id} = ${jfUserPlayback.itemId}
    where ${jfUserPlayback.userId} = ${userId} and ${jfUserPlayback.deletedAt} is null
      and ${jfUserPlayback.isPlayed} = 1 and ${episode.type} = 'Episode')`

function markedWhere(userId: string, filter: MarkedWorksFilter, marks: ReturnType<typeof marksOf>): SQL {
  const types = filter.types.filter((type) => MARKED_WORK_TYPES.includes(type))
  const saved = isNotNull(marks.favoritedAt)
  const watched = sql`${marks.played}`
  const filters: SQL[] = [touchedBy(userId), liveItem, inArray(jfMediaItems.type, types)]
  if (filter.status === 'watched') filters.push(watched)
  else if (filter.status === 'saved' || filter.status === 'unwatched') filters.push(saved, sql`not ${marks.played}`)
  else filters.push(or(saved, watched) as SQL)
  if (filter.onlyHeld) filters.push(isNotNull(jfMediaItems.addedAt))
  return and(...filters) as SQL
}

function readPlace(value: string | null): BookPlace | null {
  if (!value?.startsWith('{')) return null
  const place = JSON.parse(value) as Partial<BookPlace>
  if (typeof place.fileId !== 'string' || typeof place.location !== 'string') return null
  return {
    fileId: place.fileId,
    location: place.location,
    fraction: typeof place.fraction === 'number' ? place.fraction : 0,
    chapter: typeof place.chapter === 'string' ? place.chapter : null,
  }
}
