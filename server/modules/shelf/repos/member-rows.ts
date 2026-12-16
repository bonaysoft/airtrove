import { rowsPerStatement } from '@server/db/client'
import {
  bookAnnotations,
  jfCustomListItems,
  jfCustomLists,
  jfMediaItems,
  jfPlaybackHistory,
  jfUserPlayback,
  jfUserPreferences,
} from '@server/db/schema'
import { and, eq, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { MemberRowsRepo } from '../ports'
import type { Db } from './jf'

const saysSomething = or(
  isNotNull(jfUserPlayback.favoritedAt),
  eq(jfUserPlayback.isPlayed, true),
  gt(jfUserPlayback.positionTicks, 0),
  isNotNull(jfUserPlayback.textPosition),
)

export function createMemberRowsRepo(db: Db): MemberRowsRepo {
  return {
    async keptItems(itemIds) {
      const kept = new Set<string>()
      const size = rowsPerStatement(2, 20)
      for (let start = 0; start < itemIds.length; start += size) {
        const chunk = itemIds.slice(start, start + size)
        const inTree = or(inArray(jfMediaItems.id, chunk), inArray(jfMediaItems.rootId, chunk))
        const [marked, listed] = await Promise.all([
          db
            .selectDistinct({ id: jfMediaItems.id, rootId: jfMediaItems.rootId })
            .from(jfUserPlayback)
            .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfUserPlayback.itemId))
            .where(and(isNull(jfUserPlayback.deletedAt), saysSomething, inTree)),
          db
            .selectDistinct({ id: jfMediaItems.id, rootId: jfMediaItems.rootId })
            .from(jfCustomListItems)
            .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfCustomListItems.itemId))
            .where(and(isNull(jfCustomListItems.deletedAt), inTree)),
        ])
        for (const row of [...marked, ...listed]) {
          if (chunk.includes(row.id)) kept.add(row.id)
          else if (row.rootId && chunk.includes(row.rootId)) kept.add(row.rootId)
        }
      }
      return kept
    },

    async moveItem(fromItemId, toItemId, now) {
      const [moving, held] = await Promise.all([
        db.select().from(jfUserPlayback).where(eq(jfUserPlayback.itemId, fromItemId)),
        db.select().from(jfUserPlayback).where(eq(jfUserPlayback.itemId, toItemId)),
      ])
      const target = new Map(held.map((row) => [row.userId, row]))
      const states = moving.flatMap((row) => {
        const same = target.get(row.userId)
        if (!same) {
          return [
            db
              .update(jfUserPlayback)
              .set({ itemId: toItemId })
              .where(and(eq(jfUserPlayback.userId, row.userId), eq(jfUserPlayback.itemId, fromItemId))),
          ]
        }
        const live = row.deletedAt === null ? row : null
        const kept = same.deletedAt === null ? same : null
        const both = [live, kept].filter((state) => state !== null)
        return [
          db
            .update(jfUserPlayback)
            .set({
              positionTicks: Math.max(0, ...both.map((state) => state.positionTicks)),
              textPosition: kept?.textPosition ?? live?.textPosition ?? null,
              isPlayed: both.some((state) => state.isPlayed),
              favoritedAt: both.reduce<number | null>(
                (earliest, state) =>
                  state.favoritedAt === null ? earliest : Math.min(earliest ?? state.favoritedAt, state.favoritedAt),
                null,
              ),
              playCount: both.reduce((sum, state) => sum + state.playCount, 0),
              lastPlayedAt: both.reduce<number | null>(
                (latest, state) =>
                  state.lastPlayedAt === null ? latest : Math.max(latest ?? state.lastPlayedAt, state.lastPlayedAt),
                null,
              ),
              deletedAt: both.length > 0 ? null : same.deletedAt,
              updatedAt: now,
            })
            .where(and(eq(jfUserPlayback.userId, row.userId), eq(jfUserPlayback.itemId, toItemId))),
          db
            .delete(jfUserPlayback)
            .where(and(eq(jfUserPlayback.userId, row.userId), eq(jfUserPlayback.itemId, fromItemId))),
        ]
      })
      await db.batch([
        db
          .update(jfCustomListItems)
          .set({ itemId: toItemId, updatedAt: now })
          .where(eq(jfCustomListItems.itemId, fromItemId)),
        db.update(jfPlaybackHistory).set({ itemId: toItemId }).where(eq(jfPlaybackHistory.itemId, fromItemId)),
        ...states,
      ] as unknown as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]])
    },

    async deleteMember(userId) {
      await db.batch([
        db.delete(jfUserPlayback).where(eq(jfUserPlayback.userId, userId)),
        db.delete(jfPlaybackHistory).where(eq(jfPlaybackHistory.userId, userId)),
        db.delete(jfUserPreferences).where(eq(jfUserPreferences.userId, userId)),
        db.delete(jfCustomLists).where(eq(jfCustomLists.ownerUserId, userId)),
        db.delete(bookAnnotations).where(eq(bookAnnotations.userId, userId)),
      ])
    },
  }
}
