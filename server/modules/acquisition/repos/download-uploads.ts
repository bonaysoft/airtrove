import type { createDb } from '@server/db/client'
import { type DownloadUploadRow, downloads, downloadUploads, jfMediaFiles } from '@server/db/schema'
import { and, asc, desc, eq, isNull, lte, or } from 'drizzle-orm'
import type { DownloadUploadPartRecord, DownloadUploadRecord, DownloadUploadsRepo } from '../ports'

type Db = ReturnType<typeof createDb>

export function createDownloadUploadsRepo(db: Db): DownloadUploadsRepo {
  return {
    async create(record) {
      const rows = await db
        .insert(downloadUploads)
        .values(toRow(record))
        .onConflictDoNothing()
        .returning({ id: downloadUploads.id })
      return rows.length === 1
    },

    async get(downloadId, uploadId) {
      const rows = await db
        .select()
        .from(downloadUploads)
        .where(
          and(
            eq(downloadUploads.id, uploadId),
            eq(downloadUploads.downloadId, downloadId),
            isNull(downloadUploads.deletedAt),
          ),
        )
        .limit(1)
      return rows[0] ? toRecord(rows[0]) : null
    },

    async findByIdempotency(downloadId, idempotencyKey) {
      const rows = await db
        .select()
        .from(downloadUploads)
        .where(
          and(
            eq(downloadUploads.downloadId, downloadId),
            eq(downloadUploads.idempotencyKey, idempotencyKey),
            isNull(downloadUploads.deletedAt),
          ),
        )
        .limit(1)
      return rows[0] ? toRecord(rows[0]) : null
    },

    async listByDownload(downloadId) {
      const rows = await db
        .select()
        .from(downloadUploads)
        .where(and(eq(downloadUploads.downloadId, downloadId), isNull(downloadUploads.deletedAt)))
        .orderBy(desc(downloadUploads.createdAt), desc(downloadUploads.id))
      return rows.map(toRecord)
    },

    async recordPart(upload, part) {
      const rows = await db
        .update(downloadUploads)
        .set({
          completedPartsJson: JSON.stringify([...upload.completedParts, part]),
          updatedAt: Math.max(Date.now(), upload.updatedAt + 1),
        })
        .where(
          and(
            eq(downloadUploads.id, upload.id),
            eq(downloadUploads.downloadId, upload.downloadId),
            eq(downloadUploads.status, 'open'),
            eq(downloadUploads.updatedAt, upload.updatedAt),
            isNull(downloadUploads.deletedAt),
          ),
        )
        .returning({ id: downloadUploads.id })
      return rows.length === 1
    },
    async complete(downloadId, uploadId, expectedUpdatedAt, input) {
      const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1)
      const rows = await db
        .update(downloadUploads)
        .set({
          status: 'completed',
          completedPartsJson: JSON.stringify(input.parts),
          resultEtag: input.resultEtag,
          completedAt: input.completedAt,
          updatedAt,
        })
        .where(
          and(
            eq(downloadUploads.id, uploadId),
            eq(downloadUploads.downloadId, downloadId),
            eq(downloadUploads.updatedAt, expectedUpdatedAt),
            eq(downloadUploads.status, 'open'),
            isNull(downloadUploads.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async cancel(downloadId, uploadId, expectedUpdatedAt, canceledAt) {
      const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1)
      const rows = await db
        .update(downloadUploads)
        .set({
          status: 'canceled',
          canceledAt,
          updatedAt,
        })
        .where(
          and(
            eq(downloadUploads.id, uploadId),
            eq(downloadUploads.downloadId, downloadId),
            eq(downloadUploads.updatedAt, expectedUpdatedAt),
            eq(downloadUploads.status, 'open'),
            isNull(downloadUploads.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async reopen(downloadId, uploadId, expectedUpdatedAt, input) {
      const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1)
      const rows = await db
        .update(downloadUploads)
        .set({
          requestHash: input.requestHash,
          objectKey: input.objectKey,
          fileName: input.fileName,
          contentType: input.contentType,
          fileCount: input.fileCount,
          partSizeBytes: input.partSizeBytes,
          partCount: input.partCount,
          uploadRoute: input.uploadRoute,
          providerUploadId: input.providerUploadId,
          status: input.status,
          resultEtag: input.resultEtag,
          expiresAt: input.expiresAt,
          completedAt: input.completedAt,
          canceledAt: null,
          completedPartsJson: JSON.stringify(input.completedParts),
          updatedAt,
        })
        .where(
          and(
            eq(downloadUploads.id, uploadId),
            eq(downloadUploads.downloadId, downloadId),
            eq(downloadUploads.updatedAt, expectedUpdatedAt),
            or(eq(downloadUploads.status, 'open'), eq(downloadUploads.status, 'canceled')),
            isNull(downloadUploads.deletedAt),
          ),
        )
        .returning()
      return rows[0] ? toRecord(rows[0]) : null
    },

    async listUnfiled(now, limit) {
      const rows = await db
        .select({
          uploadId: downloadUploads.id,
          downloadId: downloads.id,
          mediaKey: downloads.resourceKey,
          specJson: downloads.specJson,
          infoHash: downloads.infoHash,
          storageId: downloadUploads.storageId,
          objectKey: downloadUploads.objectKey,
          fileName: downloadUploads.fileName,
          contentType: downloadUploads.contentType,
          sizeBytes: downloadUploads.totalBytes,
          fileIdx: downloadUploads.fileIdx,
        })
        .from(downloadUploads)
        .innerJoin(downloads, eq(downloads.id, downloadUploads.downloadId))
        .leftJoin(
          jfMediaFiles,
          and(
            eq(jfMediaFiles.storageId, downloadUploads.storageId),
            eq(jfMediaFiles.remotePath, downloadUploads.objectKey),
          ),
        )
        .where(
          and(
            eq(downloadUploads.status, 'completed'),
            isNull(downloadUploads.deletedAt),
            isNull(jfMediaFiles.id),
            or(isNull(downloadUploads.filingRetryAt), lte(downloadUploads.filingRetryAt, now)),
          ),
        )
        .orderBy(asc(downloadUploads.completedAt), asc(downloadUploads.id))
        .limit(limit)
      return rows.map(({ specJson, ...row }) => {
        const spec = JSON.parse(specJson) as { title?: string; category?: string }
        return { ...row, releaseTitle: spec.title ?? null, category: spec.category ?? null }
      })
    },

    async infoHashesOf(files) {
      const hashes = new Set<string>()
      for (let start = 0; start < files.length; start += 40) {
        const chunk = files.slice(start, start + 40)
        const rows = await db
          .select({ infoHash: downloads.infoHash })
          .from(downloadUploads)
          .innerJoin(downloads, eq(downloads.id, downloadUploads.downloadId))
          .where(
            and(
              isNull(downloadUploads.deletedAt),
              or(
                ...chunk.map((file) =>
                  and(eq(downloadUploads.storageId, file.storageId), eq(downloadUploads.objectKey, file.objectKey)),
                ),
              ),
            ),
          )
        for (const row of rows) if (row.infoHash) hashes.add(row.infoHash.toLowerCase())
      }
      return [...hashes]
    },

    async deferFiling(uploadId, retryAt) {
      await db.update(downloadUploads).set({ filingRetryAt: retryAt }).where(eq(downloadUploads.id, uploadId))
    },
  }
}

function toRow(record: DownloadUploadRecord): typeof downloadUploads.$inferInsert {
  return {
    id: record.id,
    downloadId: record.downloadId,
    storageId: record.storageId,
    idempotencyKey: record.idempotencyKey,
    requestHash: record.requestHash,
    objectKey: record.objectKey,
    fileName: record.fileName,
    contentType: record.contentType,
    fileIdx: record.fileIdx,
    fileCount: record.fileCount,
    totalBytes: record.totalBytes,
    partSizeBytes: record.partSizeBytes,
    partCount: record.partCount,
    uploadRoute: record.uploadRoute,
    providerUploadId: record.providerUploadId,
    status: record.status,
    completedPartsJson: JSON.stringify(record.completedParts),
    resultEtag: record.resultEtag,
    expiresAt: record.expiresAt,
    completedAt: record.completedAt,
    canceledAt: record.canceledAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  }
}

function toRecord(row: DownloadUploadRow): DownloadUploadRecord {
  return {
    id: row.id,
    downloadId: row.downloadId,
    storageId: row.storageId,
    idempotencyKey: row.idempotencyKey,
    requestHash: row.requestHash,
    objectKey: row.objectKey,
    fileName: row.fileName,
    contentType: row.contentType,
    fileIdx: row.fileIdx,
    fileCount: row.fileCount,
    totalBytes: row.totalBytes,
    partSizeBytes: row.partSizeBytes,
    partCount: row.partCount,
    uploadRoute: row.uploadRoute,
    providerUploadId: row.providerUploadId,
    status: row.status,
    completedParts: JSON.parse(row.completedPartsJson || '[]') as DownloadUploadPartRecord[],
    resultEtag: row.resultEtag,
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    canceledAt: row.canceledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  }
}
