import type { createDb } from '@server/db/client'
import { rowsPerStatement } from '@server/db/client'
import {
  type FilmMatchCorrectionRow,
  filmMatchCorrections,
  jfMediaItems,
  type SubscriptionRow,
  subscriptionItems,
  subscriptions,
  user,
} from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type {
  FilmMatchCorrectionRecord,
  HandledSubscriptionItem,
  SubscriptionItemRecord,
  SubscriptionRecord,
  SubscriptionsRepo,
} from '../ports'

type Db = ReturnType<typeof createDb>

const IDS_PER_STATEMENT = rowsPerStatement(1, 10)

const live = isNull(subscriptions.deletedAt)
const liveItem = isNull(subscriptionItems.deletedAt)
const liveCorrection = isNull(filmMatchCorrections.deletedAt)

export function createSubscriptionsRepo(db: Db): SubscriptionsRepo {
  async function byId(id: string): Promise<SubscriptionRecord | null> {
    const [row] = await db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.id, id), live))
      .limit(1)
    return row ? toRecord(row) : null
  }

  return {
    async listForUser(userId, sources) {
      const rows = await db
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.userId, userId),
            live,
            sources?.length ? inArray(subscriptions.source, [...sources]) : undefined,
          ),
        )
        .orderBy(desc(subscriptions.createdAt), asc(subscriptions.id))
      return rows.map(toRecord)
    },

    async pageForUser(userId, sources, window) {
      const owned = and(eq(subscriptions.userId, userId), live, inArray(subscriptions.source, [...sources]))
      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(subscriptions)
          .where(owned)
          .orderBy(desc(subscriptions.createdAt), asc(subscriptions.id))
          .limit(window.limit)
          .offset(window.offset),
        db.select({ value: count() }).from(subscriptions).where(owned),
      ])
      return { items: rows.map(toRecord), total: counted?.value ?? 0 }
    },

    get: byId,

    async find(userId, source, sourceKey) {
      const [row] = await db
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.userId, userId),
            eq(subscriptions.source, source),
            eq(subscriptions.sourceKey, sourceKey),
            live,
          ),
        )
        .limit(1)
      return row ? toRecord(row) : null
    },

    async listLive(source, limit) {
      const rows = await db
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.source, source), live))
        .orderBy(asc(subscriptions.createdAt))
        .limit(limit)
      return rows.map(toRecord)
    },

    async findByList(listId) {
      const [row] = await db
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.listId, listId), live))
        .limit(1)
      return row ? toRecord(row) : null
    },

    async listForConnector(connectorId) {
      const rows = await db
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.connectorId, connectorId), live))
        .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id))
      return rows.map(toRecord)
    },

    async keptItems(itemIds) {
      const kept = new Set<string>()
      const size = rowsPerStatement(2, 10)
      for (let start = 0; start < itemIds.length; start += size) {
        const chunk = itemIds.slice(start, start + size)
        const [subjects, handled] = await Promise.all([
          db
            .selectDistinct({ id: jfMediaItems.id, rootId: jfMediaItems.rootId })
            .from(subscriptions)
            .innerJoin(jfMediaItems, eq(jfMediaItems.id, subscriptions.itemId))
            .where(and(live, or(inArray(jfMediaItems.id, chunk), inArray(jfMediaItems.rootId, chunk)))),
          db
            .selectDistinct({ id: jfMediaItems.id, rootId: jfMediaItems.rootId })
            .from(subscriptionItems)
            .innerJoin(subscriptions, eq(subscriptions.id, subscriptionItems.subscriptionId))
            .innerJoin(jfMediaItems, eq(jfMediaItems.id, subscriptionItems.itemId))
            .where(and(live, liveItem, or(inArray(jfMediaItems.id, chunk), inArray(jfMediaItems.rootId, chunk)))),
        ])
        for (const row of [...subjects, ...handled]) {
          if (chunk.includes(row.id)) kept.add(row.id)
          else if (row.rootId && chunk.includes(row.rootId)) kept.add(row.rootId)
        }
      }
      return kept
    },

    async moveItem(fromItemId, toItemId, now) {
      await db.batch([
        db
          .update(subscriptionItems)
          .set({ deletedAt: now, updatedAt: now })
          .where(
            and(
              eq(subscriptionItems.itemId, fromItemId),
              liveItem,
              sql`exists (select 1 from ${subscriptionItems} as "kept" where "kept"."subscription_id" = ${subscriptionItems.subscriptionId} and "kept"."item_id" = ${toItemId} and "kept"."deleted_at" is null)`,
            ),
          ),
        db
          .update(subscriptionItems)
          .set({ itemId: toItemId, updatedAt: now })
          .where(eq(subscriptionItems.itemId, fromItemId)),
        db.update(subscriptions).set({ itemId: toItemId, updatedAt: now }).where(eq(subscriptions.itemId, fromItemId)),
      ])
    },

    async subscribe(record) {
      const [row] = await db
        .insert(subscriptions)
        .values(record)
        .onConflictDoUpdate({
          target: [subscriptions.userId, subscriptions.source, subscriptions.sourceKey],
          targetWhere: live,
          set: {
            action: record.action,
            scope: record.scope,
            bookFormats: record.bookFormats,
            itemId: sql`COALESCE(${record.itemId}, ${subscriptions.itemId})`,
            nextCheckAt: record.nextCheckAt,
            updatedAt: record.updatedAt,
          },
        })
        .returning()
      return toRecord(row as SubscriptionRow)
    },

    async create(record) {
      const rows = await db.insert(subscriptions).values(record).onConflictDoNothing().returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async update(id, patch, now) {
      const rows = await db
        .update(subscriptions)
        .set({ ...patch, updatedAt: now })
        .where(and(eq(subscriptions.id, id), live))
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async remove(id) {
      const now = Date.now()
      const [row] = await db
        .update(subscriptions)
        .set({ updatedAt: now, deletedAt: now })
        .where(and(eq(subscriptions.id, id), live))
        .returning()
      if (!row) return null
      await db
        .update(subscriptionItems)
        .set({ updatedAt: now, deletedAt: now })
        .where(and(eq(subscriptionItems.subscriptionId, id), liveItem))
      return toRecord(row)
    },

    async markSeen(id) {
      await db.update(subscriptions).set({ newCount: 0 }).where(eq(subscriptions.id, id))
    },

    async listDue(now, limit, sources) {
      const rows = await db
        .select({ subscription: subscriptions, role: user.role })
        .from(subscriptions)
        .innerJoin(user, eq(user.id, subscriptions.userId))
        .where(
          and(
            inArray(subscriptions.source, [...sources]),
            live,
            isNotNull(subscriptions.nextCheckAt),
            lte(subscriptions.nextCheckAt, now),
          ),
        )
        .orderBy(asc(subscriptions.nextCheckAt), asc(subscriptions.id))
        .limit(limit)
      return rows.map((row) => ({ ...toRecord(row.subscription), memberIsAdmin: row.role === 'admin' }))
    },

    async recordCheck(id, check) {
      await db
        .update(subscriptions)
        .set({
          newCount: sql`${subscriptions.newCount} + ${check.added}`,
          checkedAt: check.checkedAt,
          nextCheckAt: check.nextCheckAt,
          ...(check.result !== undefined ? { lastResult: check.result } : {}),
          ...(check.error !== undefined ? { lastError: check.error } : {}),
        })
        .where(eq(subscriptions.id, id))
    },

    async items(subscriptionId) {
      const rows = await db
        .select({
          itemId: subscriptionItems.itemId,
          state: subscriptionItems.state,
          firstSeenAt: subscriptionItems.createdAt,
        })
        .from(subscriptionItems)
        .where(and(eq(subscriptionItems.subscriptionId, subscriptionId), liveItem))
      return new Map(rows.map((row): [string, SubscriptionItemRecord] => [row.itemId, row]))
    },

    async recordItems(subscriptionId, items, now) {
      for (let start = 0; start < items.length; start += 15) {
        await db
          .insert(subscriptionItems)
          .values(
            items.slice(start, start + 15).map((item) => ({
              id: generateUuidV7(now),
              subscriptionId,
              itemId: item.itemId,
              state: item.state,
              createdAt: now,
              updatedAt: now,
            })),
          )
          .onConflictDoUpdate({
            target: [subscriptionItems.subscriptionId, subscriptionItems.itemId],
            targetWhere: liveItem,
            set: { state: sql`excluded.state`, updatedAt: now },
          })
      }
    },

    async forgetItemsExcept(subscriptionId, itemIds) {
      const keep = new Set(itemIds)
      const current = await db
        .select({ itemId: subscriptionItems.itemId })
        .from(subscriptionItems)
        .where(and(eq(subscriptionItems.subscriptionId, subscriptionId), liveItem))
      const gone = current.map((row) => row.itemId).filter((id) => !keep.has(id))
      const now = Date.now()
      for (let start = 0; start < gone.length; start += IDS_PER_STATEMENT) {
        await db
          .update(subscriptionItems)
          .set({ updatedAt: now, deletedAt: now })
          .where(
            and(
              eq(subscriptionItems.subscriptionId, subscriptionId),
              inArray(subscriptionItems.itemId, gone.slice(start, start + IDS_PER_STATEMENT)),
              liveItem,
            ),
          )
      }
    },

    async filmMatchCorrections(source) {
      const rows = await db
        .select()
        .from(filmMatchCorrections)
        .where(and(eq(filmMatchCorrections.source, source), liveCorrection))
      return rows.map(toCorrection)
    },

    async filmMatchCorrectionsForMediaKeys(mediaKeys) {
      const found: FilmMatchCorrectionRecord[] = []
      for (let start = 0; start < mediaKeys.length; start += IDS_PER_STATEMENT) {
        const rows = await db
          .select()
          .from(filmMatchCorrections)
          .where(
            and(
              inArray(filmMatchCorrections.mediaKey, mediaKeys.slice(start, start + IDS_PER_STATEMENT)),
              liveCorrection,
            ),
          )
        found.push(...rows.map(toCorrection))
      }
      return found
    },

    async saveFilmMatchCorrection(input, now) {
      const [row] = await db
        .insert(filmMatchCorrections)
        .values({
          id: generateUuidV7(now),
          source: input.source,
          sourceId: input.sourceId,
          mediaKey: input.mediaKey,
          correctedBy: input.correctedBy,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [filmMatchCorrections.source, filmMatchCorrections.sourceId],
          targetWhere: liveCorrection,
          set: { mediaKey: input.mediaKey, correctedBy: input.correctedBy, updatedAt: now },
        })
        .returning()
      return toCorrection(row as FilmMatchCorrectionRow)
    },

    async handledItems(itemIds) {
      const found: HandledSubscriptionItem[] = []
      for (let start = 0; start < itemIds.length; start += IDS_PER_STATEMENT) {
        const rows = await db
          .select({
            subscriptionId: subscriptions.id,
            userId: subscriptions.userId,
            source: subscriptions.source,
            sourceKey: subscriptions.sourceKey,
            itemId: subscriptionItems.itemId,
            state: subscriptionItems.state,
            firstSeenAt: subscriptionItems.createdAt,
          })
          .from(subscriptionItems)
          .innerJoin(subscriptions, eq(subscriptions.id, subscriptionItems.subscriptionId))
          .where(
            and(inArray(subscriptionItems.itemId, itemIds.slice(start, start + IDS_PER_STATEMENT)), liveItem, live),
          )
        found.push(...rows)
      }
      return found
    },

    async forgetItem(subscriptionId, itemId, now) {
      await db
        .update(subscriptionItems)
        .set({ updatedAt: now, deletedAt: now })
        .where(
          and(eq(subscriptionItems.subscriptionId, subscriptionId), eq(subscriptionItems.itemId, itemId), liveItem),
        )
    },

    async moveHandledItem(subscriptionId, fromItemId, toItemId, state, now) {
      const [target] = await db
        .select({ id: subscriptionItems.id })
        .from(subscriptionItems)
        .where(
          and(eq(subscriptionItems.subscriptionId, subscriptionId), eq(subscriptionItems.itemId, toItemId), liveItem),
        )
        .limit(1)
      if (target) {
        await db
          .update(subscriptionItems)
          .set({ updatedAt: now, deletedAt: now })
          .where(
            and(
              eq(subscriptionItems.subscriptionId, subscriptionId),
              eq(subscriptionItems.itemId, fromItemId),
              liveItem,
            ),
          )
        return
      }
      await db
        .update(subscriptionItems)
        .set({ itemId: toItemId, state, updatedAt: now })
        .where(
          and(eq(subscriptionItems.subscriptionId, subscriptionId), eq(subscriptionItems.itemId, fromItemId), liveItem),
        )
    },
  }
}

function toRecord({ deletedAt: _deletedAt, ...row }: SubscriptionRow): SubscriptionRecord {
  return { ...row, lastResult: row.lastResult ?? null }
}

function toCorrection({ deletedAt: _deletedAt, ...row }: FilmMatchCorrectionRow): FilmMatchCorrectionRecord {
  return row
}
