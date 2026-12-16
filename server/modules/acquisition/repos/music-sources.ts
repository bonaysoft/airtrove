import type { createDb } from '@server/db/client'
import { musicSources } from '@server/db/schema'
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { MusicSourceRecord, MusicSourcesRepo } from '../ports'

type Db = ReturnType<typeof createDb>

export function createMusicSourcesRepo(db: Db): MusicSourcesRepo {
  const live = isNull(musicSources.deletedAt)

  async function get(id: string): Promise<MusicSourceRecord | null> {
    const rows = await db
      .select()
      .from(musicSources)
      .where(and(eq(musicSources.id, id), live))
      .limit(1)
    return rows[0] ? toRecord(rows[0]) : null
  }

  async function findByPlatform(platform: string): Promise<MusicSourceRecord | null> {
    const rows = await db
      .select()
      .from(musicSources)
      .where(and(eq(musicSources.platform, platform), live))
      .limit(1)
    return rows[0] ? toRecord(rows[0]) : null
  }

  return {
    async list() {
      const rows = await db
        .select()
        .from(musicSources)
        .where(live)
        .orderBy(asc(musicSources.priority), asc(musicSources.createdAt), asc(musicSources.id))
      return rows.map(toRecord)
    },

    get,
    findByPlatform,

    async save(input) {
      const account = {
        externalAccountId: input.externalAccountId,
        displayName: input.displayName,
        avatarUrl: input.avatarUrl,
        indexOrigin: input.indexOrigin ?? null,
        credentialsEncrypted: input.credentialsEncrypted,
        status: 'connected' as const,
        healthMessage: null,
        healthCheckedAt: input.now,
        updatedAt: input.now,
      }
      const current = await findByPlatform(input.platform)
      if (current) {
        await db.update(musicSources).set(account).where(eq(musicSources.id, current.id))
      } else {
        await db
          .insert(musicSources)
          .values({ id: input.id, platform: input.platform, ...account, createdAt: input.now })
          .onConflictDoUpdate({
            target: musicSources.platform,
            targetWhere: live,
            set: account,
          })
      }
      const saved = await findByPlatform(input.platform)
      if (!saved) throw new Error('The music source disappeared while it was saved.')
      return saved
    },

    async update(id, patch, now, expectedCredentials) {
      const { enabled, ...rest } = patch
      const rows = await db
        .update(musicSources)
        .set({ ...rest, ...(enabled === undefined ? {} : { isEnabled: enabled }), updatedAt: now })
        .where(
          and(
            eq(musicSources.id, id),
            live,
            patch.indexOrigin !== undefined ? isNull(musicSources.indexOrigin) : undefined,
            expectedCredentials === undefined ? undefined : eq(musicSources.credentialsEncrypted, expectedCredentials),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async delete(id, now) {
      const rows = await db
        .update(musicSources)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(musicSources.id, id), live))
        .returning({ id: musicSources.id })
      return rows.length > 0
    },
  }
}

function toRecord(row: typeof musicSources.$inferSelect): MusicSourceRecord {
  return {
    id: row.id,
    platform: row.platform,
    externalAccountId: row.externalAccountId,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    indexOrigin: row.indexOrigin,
    credentialsEncrypted: row.credentialsEncrypted,
    status: row.status,
    enabled: row.isEnabled,
    priority: row.priority,
    healthMessage: row.healthMessage,
    healthCheckedAt: row.healthCheckedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}
