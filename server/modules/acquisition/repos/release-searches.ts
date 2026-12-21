import type { createDb } from '@server/db/client'
import { releaseSearches } from '@server/db/schema'
import type { SecretSealer } from '@server/modules/platform'
import { stripShareLinkPasscode } from '@server/modules/storage'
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
    releases: parseItems(row.itemsJson),
    expiresAt: new Date(row.expiresAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
  }
}

type StoredSearchItem = IndexerSearchItem & { passcodeEncrypted?: unknown }

/** [spec: requests/share-passcode-sealed] */
export function createSealedReleaseSearchesRepo(db: Db, sealer: SecretSealer): ReleaseSearchesRepo {
  const repo = createReleaseSearchesRepo(db)

  return {
    async save(record) {
      await repo.save({
        ...record,
        releases: await Promise.all(
          record.releases.map(async ({ id, item }) => ({ id, item: await sealItem(sealer, item) })),
        ),
      })
    },

    async get(userId, id, now) {
      const record = await repo.get(userId, id, now)
      if (!record) return null
      return {
        ...record,
        releases: await Promise.all(
          record.releases.map(async ({ id, item }) => ({ id, item: await openItem(sealer, item) })),
        ),
      }
    },

    async findRelease(userId, releaseId, now) {
      const found = await repo.findRelease(userId, releaseId, now)
      return found ? { ...found, item: await openItem(sealer, found.item) } : null
    },

    purgeExpired: (now, limit) => repo.purgeExpired(now, limit),
  }
}

async function sealItem(sealer: SecretSealer, item: IndexerSearchItem): Promise<IndexerSearchItem> {
  const { passcode, ...rest } = item
  const stripped =
    rest.protocol === 'cloudshare' && rest.downloadUrl ? stripShareLinkPasscode(rest.downloadUrl) : undefined
  const cleaned = stripped && stripped.url !== rest.downloadUrl ? { ...rest, downloadUrl: stripped.url } : rest
  const secret = passcode?.trim() || stripped?.passcode
  if (!secret) return cleaned
  const stored: StoredSearchItem = { ...cleaned, passcodeEncrypted: await sealer.seal(secret) }
  return stored as IndexerSearchItem
}

async function openItem(sealer: SecretSealer, item: IndexerSearchItem): Promise<IndexerSearchItem> {
  const { passcodeEncrypted, ...rest } = item as StoredSearchItem
  if (typeof passcodeEncrypted !== 'string' || !sealer.isSealed(passcodeEncrypted)) return rest
  try {
    const opened = await sealer.open(passcodeEncrypted)
    return typeof opened === 'string' && opened !== '' ? { ...rest, passcode: opened } : rest
  } catch {
    return rest
  }
}

function parseItems(value: string): { id: string; item: IndexerSearchItem }[] {
  try {
    return JSON.parse(value) as { id: string; item: IndexerSearchItem }[]
  } catch {
    return []
  }
}
