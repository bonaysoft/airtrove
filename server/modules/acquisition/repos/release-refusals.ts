import type { createDb } from '@server/db/client'
import { releaseRefusals } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { and, eq, gt, isNotNull, isNull, or } from 'drizzle-orm'
import type { ReleaseRefusalsRepo } from '../ports'

type Db = ReturnType<typeof createDb>

export function createReleaseRefusalsRepo(db: Db): ReleaseRefusalsRepo {
  const live = isNull(releaseRefusals.deletedAt)
  const ofAnyRequest = isNull(releaseRefusals.requestId)

  return {
    async record({ fake, ...refusal }) {
      const now = Date.now()
      const facts = {
        reason: refusal.reason,
        fileMinutes: fake?.fileMinutes ?? null,
        filmMinutes: fake?.filmMinutes ?? null,
        expiresAt: refusal.expiresAt,
        updatedAt: now,
      }
      const isOfRequest = refusal.requestId !== null
      await db
        .insert(releaseRefusals)
        .values({ ...refusal, ...facts, id: generateUuidV7(now), createdAt: now })
        .onConflictDoUpdate({
          target: [isOfRequest ? releaseRefusals.requestId : releaseRefusals.mediaKey, releaseRefusals.releaseKey],
          targetWhere: and(isOfRequest ? isNotNull(releaseRefusals.requestId) : ofAnyRequest, live),
          set: facts,
        })
    },

    async listFor({ mediaKey, requestId }, now) {
      const rows = await db
        .select()
        .from(releaseRefusals)
        .where(
          and(
            or(
              and(eq(releaseRefusals.mediaKey, mediaKey), ofAnyRequest),
              requestId === null ? undefined : eq(releaseRefusals.requestId, requestId),
            ),
            or(isNull(releaseRefusals.expiresAt), gt(releaseRefusals.expiresAt, now)),
            live,
          ),
        )
      return rows.map(({ fileMinutes, filmMinutes, ...row }) => ({
        releaseKey: row.releaseKey,
        mediaKey: row.mediaKey,
        requestId: row.requestId,
        reason: row.reason,
        fake: fileMinutes === null || filmMinutes === null ? null : { fileMinutes, filmMinutes },
        expiresAt: row.expiresAt,
      }))
    },

    async forgetFake({ mediaKey, releaseKey }) {
      const now = Date.now()
      await db
        .update(releaseRefusals)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(eq(releaseRefusals.mediaKey, mediaKey), eq(releaseRefusals.releaseKey, releaseKey), ofAnyRequest, live),
        )
    },
  }
}
