import {
  fetchedSubtitles,
  jfMediaFiles,
  jfMediaItems,
  jfMediaSubtitles,
  storages,
  subtitleSearches,
} from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import type { SubtitleLanguage } from '@shared/types/library'
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  not,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm'
import { CHINESE_SUBTITLE_LANGUAGES, FETCHED_SUBTITLE_STORAGE_ID } from '../domain/subtitle-search'
import type { FetchedSubtitleRecord, FetchedSubtitlesRepo, SubtitleSearchState, SubtitleSearchTarget } from '../ports'
import { type Db, liveItem } from './jf'
import { fileColumns, onEnabledStorage, top, topItem, toRecord, VIDEO_TYPES } from './video'

const TICKS_PER_MS = 10_000

const FETCHED_CHINESE: SubtitleLanguage[] = ['zh-Hans', 'zh-Hant']

const liveSubtitle = isNull(fetchedSubtitles.deletedAt)
const liveSearch = isNull(subtitleSearches.deletedAt)

function chineseSubtitleOf(db: Db): SQL<boolean> {
  const chinese = [...CHINESE_SUBTITLE_LANGUAGES]
  const stored = exists(
    db
      .select({ found: sql`1` })
      .from(jfMediaSubtitles)
      .where(
        and(
          eq(jfMediaSubtitles.fileId, jfMediaFiles.id),
          isNull(jfMediaSubtitles.deletedAt),
          inArray(jfMediaSubtitles.language, chinese),
        ),
      ),
  )
  const fetched = exists(
    db
      .select({ found: sql`1` })
      .from(fetchedSubtitles)
      .where(
        and(
          eq(fetchedSubtitles.fileId, jfMediaFiles.id),
          liveSubtitle,
          inArray(fetchedSubtitles.language, FETCHED_CHINESE),
        ),
      ),
  )
  return sql<boolean>`(coalesce(${stored}, 0) or coalesce(${fetched}, 0) or coalesce(${subtitleSearches.foundIn} = 'embedded', 0))`
}

function videoFilesWithSearch(db: Db, where: SQL | undefined) {
  return db
    .select({
      ...fileColumns,
      state: subtitleSearches,
      title: topItem.title,
      topDetails: topItem.details,
      topYear: topItem.year,
      runtimeTicks: jfMediaItems.runtimeTicks,
    })
    .from(jfMediaFiles)
    .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
    .innerJoin(topItem, eq(topItem.id, top))
    .innerJoin(storages, onEnabledStorage)
    .leftJoin(subtitleSearches, and(eq(subtitleSearches.fileId, jfMediaFiles.id), liveSearch))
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

export function createFetchedSubtitlesRepo(db: Db): FetchedSubtitlesRepo {
  return {
    async listForFile(mediaFileId) {
      return db
        .select(withoutContent)
        .from(fetchedSubtitles)
        .where(and(eq(fetchedSubtitles.fileId, mediaFileId), liveSubtitle))
        .orderBy(asc(fetchedSubtitles.createdAt))
    },

    async get(id) {
      const [row] = await db
        .select({ ...withoutContent, content: fetchedSubtitles.content })
        .from(fetchedSubtitles)
        .where(and(eq(fetchedSubtitles.id, id), liveSubtitle))
        .limit(1)
      return row ?? null
    },

    async add(record: FetchedSubtitleRecord) {
      const { mediaFileId, bilingual, ...rest } = record
      await db
        .insert(fetchedSubtitles)
        .values({ ...rest, fileId: mediaFileId, isBilingual: bilingual, updatedAt: record.createdAt })
    },

    async remove(ids) {
      if (ids.length === 0) return
      const now = Date.now()
      await db.batch([
        db
          .update(jfMediaSubtitles)
          .set({ deletedAt: now })
          .where(
            and(
              eq(jfMediaSubtitles.storageId, FETCHED_SUBTITLE_STORAGE_ID),
              inArray(jfMediaSubtitles.remoteId, [...ids]),
              isNull(jfMediaSubtitles.deletedAt),
            ),
          ),
        db
          .update(fetchedSubtitles)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(inArray(fetchedSubtitles.id, [...ids]), liveSubtitle)),
      ])
    },

    async countSince(since) {
      const rows = await db
        .select({ origin: fetchedSubtitles.origin, total: count() })
        .from(fetchedSubtitles)
        .where(and(gte(fetchedSubtitles.createdAt, since), liveSubtitle))
        .groupBy(fetchedSubtitles.origin)
      return Object.fromEntries(rows.map((row) => [row.origin, row.total]))
    },

    async linkToCatalogue(label, limit) {
      const rows = await unlinkedSubtitles(db).limit(limit)
      if (rows.length === 0) return 0
      const now = Date.now()
      const [first, ...rest] = rows.map((row) => {
        const stem = row.fileName.replace(/\.[^.]+$/, '')
        const fileName = `${stem}.${row.subtitle.language}${row.subtitle.origin === 'machine' ? '.machine' : ''}.${row.subtitle.format}`
        const values = {
          id: row.subtitle.id,
          itemId: row.itemId,
          fileId: row.subtitle.mediaFileId,
          storageId: FETCHED_SUBTITLE_STORAGE_ID,
          remoteId: row.subtitle.id,
          remotePath: `${row.remotePath.replace(/[^/]*$/, '')}${fileName}`,
          fileName,
          language: row.subtitle.language === 'en' ? 'eng' : 'chi',
          displayTitle: label(row.subtitle),
          codec: row.subtitle.format,
          isDefault: row.subtitle.language !== 'en' && row.subtitle.origin !== 'machine',
          isForced: false,
          createdAt: now,
          updatedAt: now,
        }
        return db
          .insert(jfMediaSubtitles)
          .values(values)
          .onConflictDoUpdate({
            target: jfMediaSubtitles.id,
            set: { itemId: values.itemId, fileId: values.fileId, deletedAt: null, updatedAt: now },
          })
      })
      await db.batch([first, ...rest])
      return rows.length
    },

    async listDue(now, limit) {
      const rows = await dueVideos(db, now)
        .orderBy(
          desc(sql`${subtitleSearches.id} IS NULL`),
          desc(jfMediaFiles.createdAt),
          asc(subtitleSearches.nextSearchAt),
        )
        .limit(limit)
      const targets: SubtitleSearchTarget[] = []
      for (const row of rows) {
        const file = toRecord(row)
        if (!file) continue
        targets.push({
          file,
          title: row.title,
          originalTitle: row.topDetails.originalTitle ?? null,
          year: row.topYear,
          runtimeMs: row.runtimeTicks ? Math.round(row.runtimeTicks / TICKS_PER_MS) : null,
          state: row.state ? toState(row.state) : null,
        })
      }
      return targets
    },

    async saveSearch(state: SubtitleSearchState) {
      const { mediaFileId, ...values } = state
      const now = Date.now()
      await db
        .insert(subtitleSearches)
        .values({ id: generateUuidV7(now), fileId: mediaFileId, ...values, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: subtitleSearches.fileId,
          targetWhere: isNull(subtitleSearches.deletedAt),
          set: { ...values, updatedAt: now },
        })
    },

    async coverage() {
      const chinese = chineseSubtitleOf(db)
      const [files] = await db
        .select({
          total: count(),
          withChinese: sql<number>`coalesce(sum(case when ${chinese} then 1 else 0 end), 0)`,
          embedded: sql<number>`coalesce(sum(case when ${subtitleSearches.foundIn} = 'embedded' then 1 else 0 end), 0)`,
        })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .innerJoin(storages, onEnabledStorage)
        .leftJoin(subtitleSearches, and(eq(subtitleSearches.fileId, jfMediaFiles.id), liveSearch))
        .where(and(isNull(jfMediaFiles.deletedAt), liveItem, inArray(jfMediaItems.type, [...VIDEO_TYPES])))
      const [fetched] = await db
        .select({ total: count() })
        .from(fetchedSubtitles)
        .innerJoin(jfMediaFiles, eq(jfMediaFiles.id, fetchedSubtitles.fileId))
        .innerJoin(storages, onEnabledStorage)
        .where(and(liveSubtitle, isNull(jfMediaFiles.deletedAt)))
      const [stored] = await db
        .select({ total: count() })
        .from(jfMediaSubtitles)
        .innerJoin(jfMediaFiles, eq(jfMediaFiles.id, jfMediaSubtitles.fileId))
        .innerJoin(storages, onEnabledStorage)
        .where(
          and(
            ne(jfMediaSubtitles.storageId, FETCHED_SUBTITLE_STORAGE_ID),
            isNotNull(jfMediaSubtitles.fileId),
            isNull(jfMediaSubtitles.deletedAt),
            isNull(jfMediaFiles.deletedAt),
          ),
        )
      return {
        total: files?.total ?? 0,
        withChinese: Number(files?.withChinese ?? 0),
        embedded: Number(files?.embedded ?? 0),
        external: (fetched?.total ?? 0) + (stored?.total ?? 0),
      }
    },

    async listMissing({ page, pageSize }) {
      const missing = and(
        or(isNull(subtitleSearches.status), eq(subtitleSearches.status, 'missing')),
        not(chineseSubtitleOf(db)),
      )
      const machine = db
        .select({ fileId: fetchedSubtitles.fileId })
        .from(fetchedSubtitles)
        .where(and(eq(fetchedSubtitles.origin, 'machine'), liveSubtitle))
      const [rows, totals] = await Promise.all([
        videoFilesWithSearch(db, missing)
          .orderBy(desc(jfMediaFiles.createdAt), asc(jfMediaFiles.id))
          .limit(pageSize)
          .offset((page - 1) * pageSize),
        db
          .select({ total: count() })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .innerJoin(topItem, eq(topItem.id, top))
          .innerJoin(storages, onEnabledStorage)
          .leftJoin(subtitleSearches, and(eq(subtitleSearches.fileId, jfMediaFiles.id), liveSearch))
          .where(
            and(
              isNull(jfMediaFiles.deletedAt),
              liveItem,
              isNull(topItem.deletedAt),
              inArray(jfMediaItems.type, [...VIDEO_TYPES]),
              missing,
            ),
          ),
      ])
      const machineFiles = new Set((await machine).map((row) => row.fileId))
      return {
        items: rows.flatMap((row) => {
          const file = toRecord(row)
          if (!file) return []
          return [
            {
              mediaFileId: file.id,
              mediaType: file.mediaType,
              tmdbId: file.tmdbId,
              title: row.title,
              seasonNumber: file.seasonNumber,
              episodeNumber: file.episodeNumber,
              posterPath: row.topDetails.posterPath ?? null,
              machineTranslated: machineFiles.has(file.id),
              nextSearchAt: row.state?.nextSearchAt ?? null,
              searched: row.state !== null,
            },
          ]
        }),
        total: totals[0]?.total ?? 0,
      }
    },

    async requeueMissing(now) {
      const rows = await db
        .update(subtitleSearches)
        .set({ nextSearchAt: now, updatedAt: now })
        .where(and(eq(subtitleSearches.status, 'missing'), liveSearch))
        .returning({ id: subtitleSearches.id })
      return rows.length
    },
  }
}

function toState(row: typeof subtitleSearches.$inferSelect): SubtitleSearchState {
  return {
    mediaFileId: row.fileId,
    status: row.status,
    foundIn: row.foundIn,
    attempts: row.attempts,
    firstSearchedAt: row.firstSearchedAt,
    lastSearchedAt: row.lastSearchedAt,
    nextSearchAt: row.nextSearchAt,
  }
}

const withoutContent = {
  id: fetchedSubtitles.id,
  mediaFileId: fetchedSubtitles.fileId,
  language: fetchedSubtitles.language,
  bilingual: fetchedSubtitles.isBilingual,
  origin: fetchedSubtitles.origin,
  sourceRef: fetchedSubtitles.sourceRef,
  releaseName: fetchedSubtitles.releaseName,
  format: fetchedSubtitles.format,
  syncScale: fetchedSubtitles.syncScale,
  syncOffsetMs: fetchedSubtitles.syncOffsetMs,
  createdAt: fetchedSubtitles.createdAt,
}

export function unlinkedSubtitles(db: Db) {
  return db
    .select({
      subtitle: withoutContent,
      itemId: jfMediaFiles.itemId,
      remotePath: jfMediaFiles.remotePath,
      fileName: jfMediaFiles.fileName,
    })
    .from(fetchedSubtitles)
    .innerJoin(jfMediaFiles, and(eq(jfMediaFiles.id, fetchedSubtitles.fileId), isNull(jfMediaFiles.deletedAt)))
    .leftJoin(
      jfMediaSubtitles,
      and(
        eq(jfMediaSubtitles.storageId, FETCHED_SUBTITLE_STORAGE_ID),
        eq(jfMediaSubtitles.remoteId, fetchedSubtitles.id),
        isNull(jfMediaSubtitles.deletedAt),
      ),
    )
    .where(and(liveSubtitle, isNull(jfMediaSubtitles.id)))
}

function dueVideos(db: Db, now: number) {
  return videoFilesWithSearch(db, or(isNull(subtitleSearches.id), lte(subtitleSearches.nextSearchAt, now)))
}

export function dueSubtitleSearches(db: Db, now: number, sources: SQLWrapper) {
  return db.select({ id: sql<number>`1` }).from(dueVideos(db, now).as('due')).where(exists(sources)).limit(1)
}
