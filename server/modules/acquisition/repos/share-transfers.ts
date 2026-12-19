import type { createDb } from '@server/db/client'
import { type ShareTransferRow, shareTransfers } from '@server/db/schema'
import type { CopyProgress } from '@server/modules/storage'
import { SHARE_TRANSFER_FAILURES, type ShareTransferFailure } from '@shared/types/acquisition'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'

type Db = ReturnType<typeof createDb>

export function createShareTransfersRepo(db: Db): ShareTransfersRepo {
  return {
    async create(record) {
      const rows = await db
        .insert(shareTransfers)
        .values(toRow(record))
        .onConflictDoNothing()
        .returning({ id: shareTransfers.id })
      return rows.length === 1
    },

    async listForRequest(requestId) {
      const rows = await db
        .select()
        .from(shareTransfers)
        .where(and(eq(shareTransfers.requestId, requestId), isNull(shareTransfers.deletedAt)))
        .orderBy(desc(shareTransfers.createdAt), desc(shareTransfers.id))
      return rows.map(toRecord)
    },

    async findById(id) {
      const rows = await db
        .select()
        .from(shareTransfers)
        .where(and(eq(shareTransfers.id, id), isNull(shareTransfers.deletedAt)))
        .limit(1)
      return rows[0] ? toRecord(rows[0]) : null
    },

    async findForRelease(requestId, releaseId, storageId) {
      const rows = await db
        .select()
        .from(shareTransfers)
        .where(
          and(
            requestId === null ? isNull(shareTransfers.requestId) : eq(shareTransfers.requestId, requestId),
            eq(shareTransfers.releaseId, releaseId),
            eq(shareTransfers.storageId, storageId),
            isNull(shareTransfers.deletedAt),
          ),
        )
        .limit(1)
      return rows[0] ? toRecord(rows[0]) : null
    },

    async resume(id, expectedUpdatedAt) {
      const updatedAt = nextUpdatedAt(expectedUpdatedAt)
      const rows = await db
        .update(shareTransfers)
        .set({ status: 'transferring', error: null, updatedAt })
        .where(
          and(
            eq(shareTransfers.id, id),
            eq(shareTransfers.updatedAt, expectedUpdatedAt),
            isNull(shareTransfers.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async saveProgress(id, progress, expectedUpdatedAt) {
      const updatedAt = nextUpdatedAt(expectedUpdatedAt)
      const rows = await db
        .update(shareTransfers)
        .set({ progressJson: JSON.stringify(progress), updatedAt })
        .where(
          and(
            eq(shareTransfers.id, id),
            eq(shareTransfers.updatedAt, expectedUpdatedAt),
            isNull(shareTransfers.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async complete(id, filedAt, expectedUpdatedAt) {
      const updatedAt = nextUpdatedAt(expectedUpdatedAt)
      const rows = await db
        .update(shareTransfers)
        .set({ status: 'completed', error: null, filedAt, updatedAt })
        .where(
          and(
            eq(shareTransfers.id, id),
            eq(shareTransfers.updatedAt, expectedUpdatedAt),
            isNull(shareTransfers.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async fail(id, error, expectedUpdatedAt) {
      const updatedAt = nextUpdatedAt(expectedUpdatedAt)
      const rows = await db
        .update(shareTransfers)
        .set({ status: 'failed', error, updatedAt })
        .where(
          and(
            eq(shareTransfers.id, id),
            eq(shareTransfers.updatedAt, expectedUpdatedAt),
            isNull(shareTransfers.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },
  }
}

function nextUpdatedAt(expected: number): number {
  return Math.max(Date.now(), expected + 1)
}

function toRow(record: ShareTransferRecord): typeof shareTransfers.$inferInsert {
  return {
    id: record.id,
    requestId: record.requestId,
    indexerId: record.indexerId,
    storageId: record.storageId,
    mediaKey: record.mediaKey,
    category: record.category,
    releaseId: record.releaseId,
    releaseTitle: record.releaseTitle,
    shareUrl: record.shareUrl,
    passcode: record.passcode,
    status: record.status,
    error: record.error,
    progressJson: JSON.stringify(record.progress),
    filedAt: record.filedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: null,
  }
}

function toRecord(row: ShareTransferRow): ShareTransferRecord {
  return {
    id: row.id,
    requestId: row.requestId,
    indexerId: row.indexerId,
    storageId: row.storageId,
    mediaKey: row.mediaKey,
    category: row.category,
    releaseId: row.releaseId,
    releaseTitle: row.releaseTitle,
    shareUrl: row.shareUrl,
    passcode: row.passcode,
    status: row.status,
    error: failureOf(row.error),
    progress: parseProgress(row.progressJson),
    filedAt: row.filedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function failureOf(value: string | null): ShareTransferFailure | null {
  if (value === null) return null
  return SHARE_TRANSFER_FAILURES.find((failure) => failure === value) ?? 'transfer-failed'
}

function parseProgress(value: string | null): Record<string, CopyProgress> {
  if (!value) return {}
  try {
    return JSON.parse(value) as Record<string, CopyProgress>
  } catch {
    return {}
  }
}
