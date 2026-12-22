import type { createDb } from '@server/db/client'
import { siteSettings } from '@server/db/schema'
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { SiteSettingsRepo } from '../ports'

type Db = ReturnType<typeof createDb>

const columns = { key: siteSettings.key, value: siteSettings.value, valueEncrypted: siteSettings.valueEncrypted }

export function createSiteSettingsRepo(db: Db): SiteSettingsRepo {
  return {
    async getMany(keys) {
      if (keys.length === 0) return []
      return db
        .select(columns)
        .from(siteSettings)
        .where(and(inArray(siteSettings.key, [...keys]), isNull(siteSettings.deletedAt)))
    },

    async put(row, now) {
      await db
        .insert(siteSettings)
        .values({ ...row, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: row.value, valueEncrypted: row.valueEncrypted, updatedAt: now, deletedAt: null },
        })
    },

    async putIfAbsent(row, now) {
      await db
        .insert(siteSettings)
        .values({ ...row, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: row.value, valueEncrypted: row.valueEncrypted, updatedAt: now, deletedAt: null },
          setWhere: isNotNull(siteSettings.deletedAt),
        })
      const [stored] = await db.select(columns).from(siteSettings).where(eq(siteSettings.key, row.key)).limit(1)
      if (!stored) throw new Error(`The site setting ${row.key} was not stored.`)
      return stored
    },

    async raise(key, value, now) {
      const json = JSON.stringify(value)
      await db
        .insert(siteSettings)
        .values({ key, value: json, valueEncrypted: null, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: json, valueEncrypted: null, updatedAt: now, deletedAt: null },
          setWhere: or(isNotNull(siteSettings.deletedAt), sql`cast(${siteSettings.value} as integer) < ${value}`),
        })
    },

    async patch(key, fields, now) {
      const json = JSON.stringify(fields)
      await db
        .insert(siteSettings)
        .values({ key, value: json, valueEncrypted: null, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: {
            value: sql`case when ${siteSettings.deletedAt} is null then json_patch(${siteSettings.value}, ${json}) else ${json} end`,
            updatedAt: now,
            deletedAt: null,
          },
        })
    },

    async delete(keys, now) {
      if (keys.length === 0) return
      await db
        .update(siteSettings)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(inArray(siteSettings.key, [...keys]), isNull(siteSettings.deletedAt)))
    },
  }
}
