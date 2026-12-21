import type { createDb } from '@server/db/client'
import { type ShareTransferRow, shareTransfers } from '@server/db/schema'
import type { SecretSealer } from '@server/modules/platform'
import type { CopyProgress } from '@server/modules/storage'
import { SHARE_TRANSFER_FAILURES, type ShareTransferFailure } from '@shared/types/acquisition'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'

type Db = ReturnType<typeof createDb>

export function createShareTransfersRepo(db: Db, sealer: SecretSealer): ShareTransfersRepo {
  return {
    async create(record) {
      const rows = await db
        .insert(shareTransfers)
        .values(await toRow(sealer, record))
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
      return Promise.all(rows.map((row) => toRecord(sealer, row)))
    },

    async findById(id) {
      const rows = await db
        .select()
        .from(shareTransfers)
        .where(and(eq(shareTransfers.id, id), isNull(shareTransfers.deletedAt)))
        .limit(1)
      return rows[0] ? toRecord(sealer, rows[0]) : null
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
      return rows[0] ? toRecord(sealer, rows[0]) : null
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
      return rows[0] ? toRecord(sealer, rows[0]) : null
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
      return rows[0] ? toRecord(sealer, rows[0]) : null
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
      return rows[0] ? toRecord(sealer, rows[0]) : null
    },

    async fail(id, error, expectedUpdatedAt, detail) {
      const updatedAt = nextUpdatedAt(expectedUpdatedAt)
      const rows = await db
        .update(shareTransfers)
        .set({ status: 'failed', error: detail ? `${error}: ${detail}` : error, updatedAt })
        .where(
          and(
            eq(shareTransfers.id, id),
            eq(shareTransfers.updatedAt, expectedUpdatedAt),
            isNull(shareTransfers.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(sealer, rows[0]) : null
    },

    async sealUnsealedPasscodes() {
      const rows = await db
        .select({ id: shareTransfers.id, value: shareTransfers.passcodeEncrypted })
        .from(shareTransfers)
      let sealed = 0
      for (const row of rows) {
        if (row.value === null || sealer.isSealed(row.value)) continue
        const value = row.value === '' ? null : await sealer.seal(row.value)
        const updated = await db
          .update(shareTransfers)
          .set({ passcodeEncrypted: value })
          .where(and(eq(shareTransfers.id, row.id), eq(shareTransfers.passcodeEncrypted, row.value)))
          .returning({ id: shareTransfers.id })
        sealed += updated.length
      }
      return sealed
    },
  }
}

function nextUpdatedAt(expected: number): number {
  return Math.max(Date.now(), expected + 1)
}

async function toRow(sealer: SecretSealer, record: ShareTransferRecord): Promise<typeof shareTransfers.$inferInsert> {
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
    passcodeEncrypted: record.passcode ? await sealer.seal(record.passcode) : null,
    status: record.status,
    error: record.error,
    progressJson: JSON.stringify(record.progress),
    filedAt: record.filedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: null,
  }
}

async function toRecord(sealer: SecretSealer, row: ShareTransferRow): Promise<ShareTransferRecord> {
  const failure = failureOf(row.error)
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
    passcode: await openPasscode(sealer, row.passcodeEncrypted),
    status: row.status,
    error: failure.error,
    errorDetail: failure.errorDetail,
    progress: parseProgress(row.progressJson),
    filedAt: row.filedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function openPasscode(sealer: SecretSealer, value: string | null): Promise<string | null> {
  if (value === null || value === '') return null
  if (!sealer.isSealed(value)) return value
  try {
    const opened = await sealer.open(value)
    return typeof opened === 'string' && opened !== '' ? opened : null
  } catch {
    return null
  }
}

function failureOf(value: string | null): { error: ShareTransferFailure | null; errorDetail: string | null } {
  if (value === null) return { error: null, errorDetail: null }
  const at = value.indexOf(': ')
  const name = at === -1 ? value : value.slice(0, at)
  const detail = at === -1 ? null : value.slice(at + 2)
  return {
    error: SHARE_TRANSFER_FAILURES.find((failure) => failure === name) ?? 'transfer-failed',
    errorDetail: detail ? detail : null,
  }
}

function parseProgress(value: string | null): Record<string, CopyProgress> {
  if (!value) return {}
  try {
    return JSON.parse(value) as Record<string, CopyProgress>
  } catch {
    return {}
  }
}
