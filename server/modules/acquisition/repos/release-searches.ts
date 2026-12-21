import type { createDb } from '@server/db/client'
import { releaseSearches } from '@server/db/schema'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import type { ReleaseSearchesRepo, ReleaseSearchRecord } from '../ports'

type Db = ReturnType<typeof createDb>

export function createReleaseSearchesRepo(db: Db): ReleaseSearchesRepo {
  const liveOf = (userId: string, now: number) =>
    and(eq(releaseSearches.userId, userId), gt(releaseSearches.expiresAt, now), isNull(releaseSearches.deletedAt))

  return {
    async save(record) {
      const createdAt = Date.parse(record.createdAt)
      const itemsJson = JSON.stringify(record.releases)
      // [spec: indexing/search/manual-streamed]
      await db
        .insert(releaseSearches)
        .values({
          id: record.id,
          userId: record.userId,
          querySignature: record.querySignature,
          itemsJson,
          expiresAt: Date.parse(record.expiresAt),
          createdAt,
          updatedAt: createdAt,
        })
        .onConflictDoUpdate({
          target: releaseSearches.id,
          set: { itemsJson, updatedAt: Date.now() },
          setWhere: eq(releaseSearches.userId, record.userId),
        })
    },

    async get(userId, id, now) {
      const rows = await db
        .select()
        .from(releaseSearches)
        .where(and(eq(releaseSearches.id, id), liveOf(userId, now)))
        .limit(1)
      return rows[0] ? toRecord(rows[0]) : null
    },

    async findRelease(userId, releaseId, now) {
      const rows = await db
        .select()
        .from(releaseSearches)
        .where(
          and(
            liveOf(userId, now),
            sql`EXISTS (SELECT 1 FROM json_each(${releaseSearches.itemsJson}) WHERE json_extract(value, '$.id') = ${releaseId})`,
          ),
        )
        .orderBy(desc(releaseSearches.createdAt))
        .limit(1)
      const search = rows[0] ? toRecord(rows[0]) : null
      const release = search?.releases.find((candidate) => candidate.id === releaseId)
      return search && release ? { item: release.item, expiresAt: search.expiresAt } : null
    },

    async purgeExpired(now, limit) {
      const deleted = await db
        .delete(releaseSearches)
        .where(
          inArray(
            releaseSearches.id,
            db
              .select({ id: releaseSearches.id })
              .from(releaseSearches)
              .where(lt(releaseSearches.expiresAt, now))
              .limit(limit),
          ),
        )
        .returning({ id: releaseSearches.id })
      return deleted.length
    },
  }
}

function toRecord(row: typeof releaseSearches.$inferSelect): ReleaseSearchRecord {
  return {
    id: row.id,
    userId: row.userId,
    querySignature: row.querySignature,
    releases: JSON.parse(row.itemsJson) as { id: string; item: IndexerSearchItem }[],
    expiresAt: new Date(row.expiresAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
  }
}
