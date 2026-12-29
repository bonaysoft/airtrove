import { jfMediaFiles, jfMediaItems, storages, storageUnidentifiedFiles } from '@server/db/schema'
import { readFileQuality } from '@server/kernel/domain/media-file'
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, max, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { PROVIDERS } from '../domain/item-keys'
import type {
  FileMediaInfo,
  IndexedTitle,
  LibraryUsage,
  LibraryVideoItems,
  MediaFileRecord,
  MediaFilesRepo,
} from '../ports'
import { LIBRARIES } from './catalog'
import { chunks, type Db, externalIdOf, itemsByExternalIds, liveItem } from './jf'

export const VIDEO_TYPES = ['Movie', 'Series', 'Season', 'Episode'] as const

export const top = sql<string>`coalesce(${jfMediaItems.rootId}, ${jfMediaItems.id})`
export const topItem = alias(jfMediaItems, 'top_item')

export const onEnabledStorage = and(
  eq(storages.id, jfMediaFiles.storageId),
  eq(storages.isEnabled, true),
  isNull(storages.deletedAt),
)

export const fileColumns = {
  file: jfMediaFiles,
  type: jfMediaItems.type,
  indexNumber: jfMediaItems.indexNumber,
  parentIndexNumber: jfMediaItems.parentIndexNumber,
  topId: topItem.id,
  topType: topItem.type,
  tmdbMovie: externalIdOf(topItem.id, PROVIDERS.tmdbMovie),
  tmdbTv: externalIdOf(topItem.id, PROVIDERS.tmdbTv),
  imdbId: externalIdOf(topItem.id, PROVIDERS.imdb),
}

export type FileRow = {
  file: typeof jfMediaFiles.$inferSelect
  type: string
  indexNumber: number | null
  parentIndexNumber: number | null
  topType: string
  tmdbMovie: string | null
  tmdbTv: string | null
  imdbId: string | null
}

function videoFiles(db: Db, where: SQL | undefined) {
  return db
    .select(fileColumns)
    .from(jfMediaFiles)
    .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
    .innerJoin(topItem, eq(topItem.id, top))
    .innerJoin(storages, onEnabledStorage)
    .where(
      and(
        isNull(jfMediaFiles.deletedAt),
        liveItem,
        isNull(topItem.deletedAt),
        inArray(jfMediaItems.type, [...VIDEO_TYPES]),
        where,
      ),
    )
}

export function toRecord(row: FileRow): MediaFileRecord | null {
  const movie = row.topType === 'Movie'
  const tmdbId = Number(movie ? row.tmdbMovie : row.tmdbTv)
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null
  const season = row.type === 'Episode' ? row.parentIndexNumber : row.type === 'Season' ? row.indexNumber : null
  return {
    id: row.file.id,
    itemId: row.file.itemId,
    tmdbId,
    imdbId: row.imdbId,
    mediaType: movie ? 'movie' : 'series',
    seasonNumber: season,
    episodeNumber: row.type === 'Episode' ? row.indexNumber : null,
    storageId: row.file.storageId,
    key: row.file.remoteId,
    objectKey: row.file.remotePath,
    fileName: row.file.fileName,
    sizeBytes: row.file.size,
    quality: (row.file.mediaInfo as FileMediaInfo | null)?.quality ?? readFileQuality(row.file.fileName),
    createdAt: row.file.createdAt,
    updatedAt: row.file.updatedAt,
  }
}

function records(rows: FileRow[]): MediaFileRecord[] {
  return rows.flatMap((row) => toRecord(row) ?? [])
}

async function titleItems(db: Db, mediaType: 'movie' | 'series', tmdbIds: readonly number[]) {
  const provider = mediaType === 'movie' ? PROVIDERS.tmdbMovie : PROVIDERS.tmdbTv
  return [...(await itemsByExternalIds(db, provider, tmdbIds.map(String))).values()]
}

function numbers(season: number | undefined, episode: number | undefined): SQL | undefined {
  return and(
    season === undefined
      ? undefined
      : or(
          and(eq(jfMediaItems.type, 'Episode'), eq(jfMediaItems.parentIndexNumber, season)),
          and(eq(jfMediaItems.type, 'Season'), eq(jfMediaItems.indexNumber, season)),
        ),
    episode === undefined ? undefined : and(eq(jfMediaItems.type, 'Episode'), eq(jfMediaItems.indexNumber, episode)),
  )
}

export function createMediaFilesRepo(db: Db): MediaFilesRepo {
  return {
    async list(input) {
      let tops: string[] | null = null
      if (input.tmdbId !== undefined) tops = await titleItems(db, input.mediaType ?? 'movie', [input.tmdbId])
      if (input.imdbId !== undefined) {
        const byImdb = [...(await itemsByExternalIds(db, PROVIDERS.imdb, [input.imdbId])).values()]
        tops = tops ? tops.filter((id) => byImdb.includes(id)) : byImdb
      }
      if (tops?.length === 0) return { items: [], total: 0 }
      const where = and(tops ? inArray(topItem.id, tops) : undefined, numbers(input.seasonNumber, input.episodeNumber))
      const rows = await videoFiles(db, where)
        .orderBy(desc(jfMediaFiles.createdAt), asc(jfMediaFiles.id))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize)
      const [total] = await db
        .select({ value: count() })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .innerJoin(topItem, eq(topItem.id, top))
        .innerJoin(storages, onEnabledStorage)
        .where(
          and(
            isNull(jfMediaFiles.deletedAt),
            liveItem,
            isNull(topItem.deletedAt),
            inArray(jfMediaItems.type, [...VIDEO_TYPES]),
            where,
          ),
        )
      return { items: records(rows), total: total?.value ?? 0 }
    },

    async get(id) {
      const [row] = await videoFiles(db, eq(jfMediaFiles.id, id)).limit(1)
      return row ? toRecord(row) : null
    },

    async largestIn(storageId) {
      const [row] = await db
        .select({ objectKey: jfMediaFiles.remotePath })
        .from(jfMediaFiles)
        .where(and(eq(jfMediaFiles.storageId, storageId), isNull(jfMediaFiles.deletedAt)))
        .orderBy(desc(jfMediaFiles.size))
        .limit(1)
      return row ?? null
    },

    async listByTitles(mediaType, tmdbIds, seasonNumber) {
      const out: MediaFileRecord[] = []
      for (const chunk of chunks(await titleItems(db, mediaType, tmdbIds))) {
        const rows = await videoFiles(db, and(inArray(topItem.id, chunk), numbers(seasonNumber, undefined))).orderBy(
          asc(jfMediaFiles.createdAt),
          asc(jfMediaFiles.id),
        )
        out.push(...records(rows))
      }
      return out
    },

    async countSeriesEpisodes(tmdbIds) {
      const counts = new Map<string, { tmdbId: number; seasonNumber: number; episodes: Set<number> }>()
      for (const file of await this.listByTitles('series', tmdbIds)) {
        if (file.seasonNumber === null || file.episodeNumber === null) continue
        const id = `${file.tmdbId}:${file.seasonNumber}`
        const entry = counts.get(id) ?? { tmdbId: file.tmdbId, seasonNumber: file.seasonNumber, episodes: new Set() }
        entry.episodes.add(file.episodeNumber)
        counts.set(id, entry)
      }
      return [...counts.values()].map(({ episodes, ...entry }) => ({ ...entry, episodeCount: episodes.size }))
    },

    async listTitles() {
      const rows = await db
        .select({
          topId: topItem.id,
          addedAt: max(jfMediaFiles.createdAt),
        })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .innerJoin(topItem, eq(topItem.id, top))
        .innerJoin(storages, onEnabledStorage)
        .where(
          and(
            isNull(jfMediaFiles.deletedAt),
            liveItem,
            isNull(topItem.deletedAt),
            inArray(topItem.type, ['Movie', 'Series']),
          ),
        )
        .groupBy(topItem.id)
      const addedAt = new Map(rows.map((row) => [row.topId, row.addedAt ?? 0]))
      const titles: IndexedTitle[] = []
      for (const chunk of chunks([...addedAt.keys()])) {
        const items = await db
          .select({
            item: jfMediaItems,
            tmdbMovie: externalIdOf(jfMediaItems.id, PROVIDERS.tmdbMovie),
            tmdbTv: externalIdOf(jfMediaItems.id, PROVIDERS.tmdbTv),
          })
          .from(jfMediaItems)
          .where(inArray(jfMediaItems.id, chunk))
        for (const { item, tmdbMovie, tmdbTv } of items) {
          const tmdbId = Number(item.type === 'Movie' ? tmdbMovie : tmdbTv)
          if (!Number.isFinite(tmdbId) || tmdbId <= 0) continue
          const details = item.details ?? {}
          titles.push({
            mediaType: item.type === 'Movie' ? 'movie' : 'series',
            tmdbId,
            addedAt: addedAt.get(item.id) ?? 0,
            catalog: {
              title: item.title,
              originalTitle: details.originalTitle ?? null,
              overview: details.overview ?? null,
              year: item.year,
              rating: item.communityRating,
              genres: details.genres ?? [],
              posterPath: details.posterPath ?? null,
              backdropPath: details.backdropPath ?? null,
            },
          })
        }
      }
      return titles
    },
  }
}

export function createLibraryVideoItems(db: Db): LibraryVideoItems {
  return {
    async usage() {
      const bytes = await db
        .select({
          storageId: jfMediaFiles.storageId,
          libraryId: jfMediaItems.libraryId,
          bytes: sql<number>`coalesce(sum(${jfMediaFiles.size}), 0)`,
        })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .where(and(isNull(jfMediaFiles.deletedAt), liveItem))
        .groupBy(jfMediaFiles.storageId, jfMediaItems.libraryId)
      const held = await db
        .select({ type: jfMediaItems.type, items: count() })
        .from(jfMediaItems)
        .where(
          and(liveItem, isNotNull(jfMediaItems.addedAt), inArray(jfMediaItems.type, ['Movie', 'Series', 'Episode'])),
        )
        .groupBy(jfMediaItems.type)
      const unidentified = await db
        .select({
          storageId: storageUnidentifiedFiles.storageId,
          bytes: sql<number>`coalesce(sum(${storageUnidentifiedFiles.sizeBytes}), 0)`,
        })
        .from(storageUnidentifiedFiles)
        .where(
          and(
            inArray(storageUnidentifiedFiles.status, ['unidentified', 'skipped']),
            isNull(storageUnidentifiedFiles.deletedAt),
          ),
        )
        .groupBy(storageUnidentifiedFiles.storageId)
      type Usage = LibraryUsage['storages'][number]
      const storagesUsage = new Map<string, Usage>()
      const entryOf = (storageId: string): Usage =>
        storagesUsage.get(storageId) ?? { storageId, movie: 0, series: 0, music: 0, book: 0, unidentified: 0 }
      const field = {
        [LIBRARIES.movies.id]: 'movie',
        [LIBRARIES.tvshows.id]: 'series',
        [LIBRARIES.music.id]: 'music',
        [LIBRARIES.books.id]: 'book',
      } as const
      for (const row of bytes) {
        const kind = row.libraryId ? field[row.libraryId] : undefined
        if (!kind) continue
        const entry = entryOf(row.storageId)
        entry[kind] += Number(row.bytes)
        storagesUsage.set(row.storageId, entry)
      }
      for (const row of unidentified) {
        const entry = entryOf(row.storageId)
        entry.unidentified += Number(row.bytes)
        storagesUsage.set(row.storageId, entry)
      }
      const countOf = (type: string) => Number(held.find((row) => row.type === type)?.items ?? 0)
      return {
        storages: [...storagesUsage.values()],
        library: { movies: countOf('Movie'), series: countOf('Series'), episodes: countOf('Episode') },
      }
    },
  }
}
