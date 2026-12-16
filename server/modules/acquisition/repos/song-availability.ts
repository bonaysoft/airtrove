import type { createDb } from '@server/db/client'
import { rowsPerStatement } from '@server/db/client'
import { musicSourceAvailabilities } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { SongAvailability, SongAvailabilityRepo } from '../ports'

type Db = ReturnType<typeof createDb>
const ROWS_PER_INSERT = rowsPerStatement(10)
const IDS_PER_SELECT = rowsPerStatement(1, 10)

export function createSongAvailabilityRepo(db: Db): SongAvailabilityRepo {
  return {
    async forItems(musicSourceId, itemIds) {
      const found = new Map<string, SongAvailability>()
      const ids = [...new Set(itemIds)]
      for (let start = 0; start < ids.length; start += IDS_PER_SELECT) {
        const rows = await db
          .select()
          .from(musicSourceAvailabilities)
          .where(
            and(
              eq(musicSourceAvailabilities.musicSourceId, musicSourceId),
              inArray(musicSourceAvailabilities.itemId, ids.slice(start, start + IDS_PER_SELECT)),
              isNull(musicSourceAvailabilities.deletedAt),
            ),
          )
        for (const row of rows) {
          found.set(row.itemId, {
            itemId: row.itemId,
            status: row.status,
            reason: row.reason,
            providerCode: row.providerCode,
            providerDetails: JSON.parse(row.providerDetailsJson) as SongAvailability['providerDetails'],
            checkedAt: row.checkedAt,
          })
        }
      }
      return found
    },

    async save(musicSourceId, answers) {
      const now = Date.now()
      const rows = answers.map(({ providerDetails, ...answer }) => ({
        id: generateUuidV7(now),
        musicSourceId,
        ...answer,
        providerDetailsJson: JSON.stringify(providerDetails),
        createdAt: now,
        updatedAt: now,
      }))
      for (let start = 0; start < rows.length; start += ROWS_PER_INSERT) {
        await db
          .insert(musicSourceAvailabilities)
          .values(rows.slice(start, start + ROWS_PER_INSERT))
          .onConflictDoUpdate({
            target: [musicSourceAvailabilities.musicSourceId, musicSourceAvailabilities.itemId],
            targetWhere: isNull(musicSourceAvailabilities.deletedAt),
            set: {
              status: sql`excluded.status`,
              reason: sql`excluded.reason`,
              providerCode: sql`excluded.provider_code`,
              providerDetailsJson: sql`excluded.provider_details_json`,
              checkedAt: sql`excluded.checked_at`,
              updatedAt: sql`excluded.updated_at`,
            },
          })
      }
    },

    async moveItem(fromItemId, toItemId, now) {
      await db.batch([
        db
          .delete(musicSourceAvailabilities)
          .where(
            and(
              eq(musicSourceAvailabilities.itemId, fromItemId),
              sql`exists (select 1 from ${musicSourceAvailabilities} as "kept" where "kept"."music_source_id" = ${musicSourceAvailabilities.musicSourceId} and "kept"."item_id" = ${toItemId} and "kept"."deleted_at" is null)`,
            ),
          ),
        db
          .update(musicSourceAvailabilities)
          .set({ itemId: toItemId, updatedAt: now })
          .where(eq(musicSourceAvailabilities.itemId, fromItemId)),
      ])
    },

    async clear(musicSourceId) {
      await db.delete(musicSourceAvailabilities).where(eq(musicSourceAvailabilities.musicSourceId, musicSourceId))
    },
  }
}
