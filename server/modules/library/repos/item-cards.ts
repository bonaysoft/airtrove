import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems } from '@server/db/schema'
import { airMetaKey, buildTmdbMediaKey } from '@shared/media-key'
import { MediaCatalog } from '@tftt/airfin-core'
import { and, asc, between, eq, gt, inArray, isNotNull, isNull, lt, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import {
  albumKey,
  artistKey,
  BOOK_ITEM_PROVIDERS,
  bookKey,
  bookOfExternalId,
  type CatalogKey,
  episodeKey,
  LEGACY_BOOK_ITEM_PROVIDERS,
  legacyBookOfExternalId,
  movieKey,
  PROVIDERS,
  seriesKey,
} from '../domain/item-keys'
import type { BookCardRecord, CalendarItemRecord, CardDetails, DueItem, ItemCardsRepo, TitleCardRecord } from '../ports'
import { chunks, type Db, externalIdOf, IDS_PER_STATEMENT, itemsByExternalIds, liveItem } from './jf'

const WORKS = ['Movie', 'Series', 'Book', 'AudioBook'] as const

const WORK_PROVIDERS = [
  PROVIDERS.tmdbMovie,
  PROVIDERS.tmdbTv,
  PROVIDERS.airmetaArtist,
  PROVIDERS.airmetaAlbum,
  ...BOOK_ITEM_PROVIDERS,
  ...LEGACY_BOOK_ITEM_PROVIDERS,
]

const workIdOf = sql<string | null>`(select "wid"."provider" || char(9) || "wid"."external_id"
  from ${jfMediaItemExternalIds} as "wid"
  where "wid"."item_id" = ${jfMediaItems}."id" and "wid"."deleted_at" is null
    and ("wid"."provider" in (${sql.join(
      WORK_PROVIDERS.map((provider) => sql`${provider}`),
      sql`, `,
    )}))
  order by "wid"."provider" not like 'airmeta-%', "wid"."created_at", "wid"."id" limit 1)`

const series = alias(jfMediaItems, 'series_item')

const heldArtist = and(
  eq(jfMediaItems.type, 'MusicArtist'),
  isNotNull(jfMediaItems.addedAt),
  isNotNull(externalIdOf(jfMediaItems.id, PROVIDERS.airmetaArtist)),
)

const heldAlbum = and(
  eq(jfMediaItems.type, 'MusicAlbum'),
  sql`exists (select 1 from ${jfMediaItems} as "track"
    join ${jfMediaFiles} as "track_file" on "track_file"."item_id" = "track"."id" and "track_file"."deleted_at" is null
    where "track"."parent_id" = ${jfMediaItems}."id" and "track"."deleted_at" is null)`,
)

const legacyBookOnly = sql`${jfMediaItems.type} in ('Book', 'AudioBook') and not exists (
  select 1 from ${jfMediaItemExternalIds} as "amid"
  where "amid"."item_id" = ${jfMediaItems}."id" and "amid"."deleted_at" is null
    and "amid"."provider" in (${sql.join(
      BOOK_ITEM_PROVIDERS.map((provider) => sql`${provider}`),
      sql`, `,
    )})
)`

export function createItemCardsRepo(db: Db): ItemCardsRepo {
  return {
    async titleCards(titles) {
      const cards = new Map<string, TitleCardRecord>()
      for (const kind of ['movie', 'tv'] as const) {
        const ids = titles.filter((title) => title.kind === kind).map((title) => String(title.tmdbId))
        if (ids.length === 0) continue
        const items = await itemsByExternalIds(db, kind === 'movie' ? PROVIDERS.tmdbMovie : PROVIDERS.tmdbTv, ids)
        const byItem = new Map([...items].map(([tmdbId, itemId]) => [itemId, Number(tmdbId)]))
        for (const chunk of chunks([...byItem.keys()])) {
          const rows = await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk))
          for (const row of rows) {
            const tmdbId = byItem.get(row.id) as number
            cards.set(buildTmdbMediaKey(kind, tmdbId), {
              itemId: row.id,
              kind,
              tmdbId,
              title: row.title,
              year: row.year,
              premiereDate: row.premiereDate,
              communityRating: row.communityRating,
              details: (row.details ?? {}) as CardDetails,
              held: row.addedAt !== null,
            })
          }
        }
      }
      return cards
    },

    async bookCards(mediaKeys) {
      const cards = new Map<string, BookCardRecord>()
      const byProvider = new Map<string, Map<string, string>>()
      for (const mediaKey of mediaKeys) {
        const key = bookKey(mediaKey, 'ebook')
        if (!key || key.type === 'Season' || key.type === 'Episode') continue
        const ids = byProvider.get(key.provider) ?? new Map<string, string>()
        ids.set(key.externalId, mediaKey)
        byProvider.set(key.provider, ids)
      }
      for (const [provider, ids] of byProvider) {
        const items = await itemsByExternalIds(db, provider, [...ids.keys()])
        const keyOf = new Map([...items].map(([externalId, itemId]) => [itemId, ids.get(externalId) as string]))
        for (const chunk of chunks([...keyOf.keys()])) {
          const rows = await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk))
          for (const row of rows) {
            cards.set(keyOf.get(row.id) as string, {
              title: row.title,
              year: row.year,
              details: (row.details ?? {}) as CardDetails,
            })
          }
        }
      }
      return cards
    },

    async listDue({ before, dailyBefore, itemIds }, limit) {
      const work = and(inArray(jfMediaItems.type, [...WORKS]), isNull(jfMediaItems.parentId))
      const heldEpisode = and(
        eq(jfMediaItems.type, 'Episode'),
        isNotNull(jfMediaItems.addedAt),
        isNotNull(jfMediaItems.parentIndexNumber),
      )
      const poster = sql`json_extract(${jfMediaItems.details}, '$.posterPath')`
      const retryArtwork = sql<number>`(${jfMediaItems.type} in ('MusicArtist', 'MusicAlbum') and
        (${poster} is null or ${poster} like 'https://coverartarchive.org/%'))`
      const due = or(
        and(retryArtwork, lt(jfMediaItems.refreshedAt, dailyBefore)),
        isNull(jfMediaItems.refreshedAt),
        lt(jfMediaItems.refreshedAt, before),
        and(
          eq(jfMediaItems.type, 'Series'),
          eq(jfMediaItems.status, 'Continuing'),
          lt(jfMediaItems.refreshedAt, dailyBefore),
        ),
        and(
          eq(jfMediaItems.type, 'Episode'),
          eq(series.status, 'Continuing'),
          lt(jfMediaItems.refreshedAt, dailyBefore),
        ),
      ) as SQL
      const rows = await db
        .select({
          id: jfMediaItems.id,
          type: jfMediaItems.type,
          refreshedAt: jfMediaItems.refreshedAt,
          season: jfMediaItems.parentIndexNumber,
          episode: jfMediaItems.indexNumber,
          retryArtwork,
          workId: workIdOf,
          seriesTmdbId: externalIdOf(series.id, PROVIDERS.tmdbTv),
        })
        .from(jfMediaItems)
        .leftJoin(series, eq(series.id, jfMediaItems.rootId))
        .where(
          and(
            liveItem,
            or(work, heldEpisode, heldArtist, heldAlbum),
            itemIds ? inArray(jfMediaItems.id, itemIds.slice(0, IDS_PER_STATEMENT)) : due,
          ),
        )
        .orderBy(sql`not (${legacyBookOnly})`, sql`coalesce(${jfMediaItems.refreshedAt}, 0)`, asc(jfMediaItems.id))
        .limit(limit)
      return rows.flatMap((row): DueItem[] => {
        const base = { itemId: row.id, refreshedAt: row.refreshedAt }
        if (row.type === 'Episode') {
          const tmdbId = Number(row.seriesTmdbId)
          if (!(tmdbId > 0) || row.season === null || row.episode === null) return []
          return [
            { ...base, key: episodeKey(tmdbId, row.season, row.episode), mediaKey: buildTmdbMediaKey('tv', tmdbId) },
          ]
        }
        const [provider, externalId] = row.workId?.split('\t') ?? []
        if (!provider || !externalId) return []
        const tmdbId = Number(externalId)
        if (provider === PROVIDERS.tmdbMovie && tmdbId > 0) {
          return [{ ...base, key: movieKey(tmdbId), mediaKey: buildTmdbMediaKey('movie', tmdbId) }]
        }
        if (provider === PROVIDERS.tmdbTv && tmdbId > 0) {
          return [{ ...base, key: seriesKey(tmdbId), mediaKey: buildTmdbMediaKey('tv', tmdbId) }]
        }
        if (provider === PROVIDERS.airmetaArtist) {
          return [
            {
              ...base,
              retryArtwork: Boolean(row.retryArtwork),
              key: artistKey(externalId),
              mediaKey: airMetaKey('artist', externalId),
            },
          ]
        }
        if (provider === PROVIDERS.airmetaAlbum) {
          return [
            {
              ...base,
              retryArtwork: Boolean(row.retryArtwork),
              key: albumKey(externalId),
              mediaKey: airMetaKey('album', externalId),
            },
          ]
        }
        const book = bookOfExternalId({ provider, externalId }) ?? legacyBookOfExternalId({ provider, externalId })
        if (!book) return []
        const key: CatalogKey = { type: row.type === 'AudioBook' ? 'AudioBook' : 'Book', provider, externalId }
        return [{ ...base, key, mediaKey: book.mediaKey }]
      })
    },

    async deferRefresh(itemId, refreshedAt) {
      await db.update(jfMediaItems).set({ refreshedAt }).where(eq(jfMediaItems.id, itemId))
    },

    async calendar({ movieItemIds, seriesItemIds, from, to }) {
      const entries: CalendarItemRecord[] = []
      for (const chunk of chunks([...new Set(movieItemIds)])) {
        const rows = await db
          .select({
            item: jfMediaItems,
            tmdbId: externalIdOf(jfMediaItems.id, PROVIDERS.tmdbMovie),
          })
          .from(jfMediaItems)
          .where(and(inArray(jfMediaItems.id, chunk), liveItem))
        for (const { item, tmdbId } of rows) {
          if (!(Number(tmdbId) > 0)) continue
          const details = (item.details ?? {}) as CardDetails
          const releases =
            details.releases ?? (item.premiereDate ? [{ date: item.premiereDate, release: 'theatrical' as const }] : [])
          for (const { date, release } of releases) {
            if (date < from || date > to) continue
            entries.push({
              titleItemId: item.id,
              kind: 'movie',
              tmdbId: Number(tmdbId),
              title: item.title,
              posterPath: details.posterPath ?? null,
              genres: details.genres ?? [],
              date,
              seasonNumber: null,
              episodeNumber: null,
              episodeTitle: null,
              airTime: null,
              release,
              seasonFinale: false,
              held: item.addedAt !== null,
            })
          }
        }
      }
      for (const chunk of chunks([...new Set(seriesItemIds)])) {
        const rows = await db
          .select({
            episode: jfMediaItems,
            show: series,
            tmdbId: externalIdOf(series.id, PROVIDERS.tmdbTv),
          })
          .from(jfMediaItems)
          .innerJoin(series, eq(series.id, jfMediaItems.rootId))
          .where(
            and(
              inArray(jfMediaItems.rootId, chunk),
              eq(jfMediaItems.type, 'Episode'),
              liveItem,
              between(jfMediaItems.premiereDate, from, to),
            ),
          )
        for (const { episode, show, tmdbId } of rows) {
          const details = (show.details ?? {}) as CardDetails
          if (!episode.premiereDate || !(Number(tmdbId) > 0)) continue
          entries.push({
            titleItemId: show.id,
            kind: 'tv',
            tmdbId: Number(tmdbId),
            title: show.title,
            posterPath: details.posterPath ?? null,
            genres: details.genres ?? [],
            date: episode.premiereDate,
            seasonNumber: episode.parentIndexNumber,
            episodeNumber: episode.indexNumber,
            episodeTitle: /^Episode \d+$/u.test(episode.title) ? null : episode.title,
            airTime: (episode.details as CardDetails | null)?.airTime ?? null,
            release: null,
            seasonFinale: (episode.details as CardDetails | null)?.seasonFinale === true,
            held: episode.addedAt !== null,
          })
        }
      }
      return entries
    },

    async listUnreferenced(createdBefore, limit, after) {
      const part = alias(jfMediaItems, 'part')
      const rows = await db
        .select({ id: jfMediaItems.id, type: jfMediaItems.type, workId: workIdOf, createdAt: jfMediaItems.createdAt })
        .from(jfMediaItems)
        .where(
          and(
            liveItem,
            inArray(jfMediaItems.type, [...WORKS]),
            isNull(jfMediaItems.parentId),
            isNull(jfMediaItems.addedAt),
            lt(jfMediaItems.createdAt, createdBefore),
            after
              ? or(
                  gt(jfMediaItems.createdAt, after.createdAt),
                  and(eq(jfMediaItems.createdAt, after.createdAt), gt(jfMediaItems.id, after.itemId)),
                )
              : undefined,
            sql`not exists (select 1 from ${jfMediaItems} as ${part} where ${part.rootId} = ${jfMediaItems.id}
              and ${part.deletedAt} is null and ${part.addedAt} is not null)`,
          ),
        )
        .orderBy(asc(jfMediaItems.createdAt), asc(jfMediaItems.id))
        .limit(limit)
      return rows.flatMap((row) => {
        const [provider, externalId] = row.workId?.split('\t') ?? []
        if (!provider || !externalId) return []
        const base = { itemId: row.id, createdAt: row.createdAt }
        if (provider === PROVIDERS.tmdbMovie)
          return [{ ...base, mediaKey: buildTmdbMediaKey('movie', Number(externalId)) }]
        if (provider === PROVIDERS.tmdbTv) return [{ ...base, mediaKey: buildTmdbMediaKey('tv', Number(externalId)) }]
        const book = bookOfExternalId({ provider, externalId })
        return book ? [{ ...base, mediaKey: book.mediaKey }] : []
      })
    },

    async remove(itemIds) {
      const catalog = new MediaCatalog(db)
      for (const itemId of itemIds) await catalog.removeItem(itemId)
    },
  }
}
