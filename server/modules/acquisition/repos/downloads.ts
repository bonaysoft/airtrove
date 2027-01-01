import type { createDb } from '@server/db/client'
import { downloaders, downloads, user } from '@server/db/schema'
import { FINISHED_DOWNLOAD_STATUSES } from '@shared/downloads'
import type { LeftOutFile } from '@shared/types/acquisition'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, lt, notInArray, type SQL, sql } from 'drizzle-orm'
import type { AdminDownloadFilter, DownloadRecord, DownloadStatus, DownloadsRepo } from '../ports'

type Db = ReturnType<typeof createDb>

export function createDownloadsRepo(db: Db): DownloadsRepo {
  return {
    async findByIdempotency(userId, key) {
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.userId, userId), eq(downloads.idempotencyKey, key), live()))
        .limit(1)
      return rows[0] ? mapDownload(rows[0]) : null
    },
    async create(record) {
      const rows = await db
        .insert(downloads)
        .values(toRow(record))
        .onConflictDoNothing()
        .returning({ id: downloads.id })
      return rows.length === 1
    },
    async get(userId, id) {
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.userId, userId), eq(downloads.id, id), live()))
        .limit(1)
      return rows[0] ? mapDownload(rows[0]) : null
    },
    async findById(id) {
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.id, id), live()))
        .limit(1)
      return rows[0] ? mapDownload(rows[0]) : null
    },
    async listForMedia(mediaKeys, statuses) {
      if (mediaKeys.length === 0 || statuses.length === 0) return []
      const rows = await db
        .select()
        .from(downloads)
        .where(and(inArray(downloads.status, [...statuses]), inArray(downloads.resourceKey, [...mediaKeys]), live()))
        .orderBy(desc(downloads.createdAt), desc(downloads.id))
      return rows.map(mapDownload)
    },
    async getAssigned(downloaderId, id) {
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.downloaderId, downloaderId), eq(downloads.id, id), live()))
        .limit(1)
      return rows[0] ? mapDownload(rows[0]) : null
    },
    async listOnNode(downloaderNodeId, statuses) {
      if (statuses.length === 0) return []
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.downloaderNodeId, downloaderNodeId), inArray(downloads.status, [...statuses]), live()))
      return rows.map(mapDownload)
    },
    async listAssigned(downloaderId, statuses) {
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.downloaderId, downloaderId), inArray(downloads.status, [...statuses]), live()))
        .orderBy(downloads.createdAt, downloads.id)
      return rows.map(mapDownload)
    },
    async listAutoRoutedInQueue(downloaderId, limit) {
      const rows = await db
        .select()
        .from(downloads)
        .where(autoRoutedQueue(downloaderId))
        .orderBy(downloads.createdAt, downloads.id)
        .limit(limit)
      return rows.map(mapDownload)
    },
    async listPausedBefore(before, limit) {
      const rows = await db
        .select()
        .from(downloads)
        .where(pausedBefore(Date.parse(before)))
        .orderBy(downloads.suspensionCreatedAt)
        .limit(limit)
      return rows.map(mapDownload)
    },
    async listReconciliationCandidates(limit) {
      const rows = await db
        .select()
        .from(downloads)
        .where(
          and(
            inArray(downloads.status, ['submitting', 'submissionUnknown']),
            lt(downloads.updatedAt, Date.now() - 60_000),
            live(),
          ),
        )
        .orderBy(downloads.updatedAt)
        .limit(limit)
      return rows.map(mapDownload)
    },
    async list(userId, input) {
      const where = and(
        eq(downloads.userId, userId),
        input.status ? eq(downloads.status, input.status) : undefined,
        live(),
      )
      const [items, totals] = await Promise.all([
        db
          .select()
          .from(downloads)
          .where(where)
          .orderBy(desc(downloads.createdAt), desc(downloads.id))
          .limit(input.pageSize)
          .offset((input.page - 1) * input.pageSize),
        db.select({ value: count() }).from(downloads).where(where),
      ])
      return { items: items.map(mapDownload), total: totals[0]?.value ?? 0 }
    },
    async overview(userId) {
      const rows = await db
        .select({
          status: downloads.status,
          value: count(),
          runningBps: sql<number>`sum(CASE WHEN ${downloads.status} = 'running' THEN ${downloads.downloadBps} ELSE 0 END)`,
          runningUploadBps: sql<number>`sum(CASE WHEN ${downloads.status} = 'running' THEN ${downloads.storageUploadBps} ELSE 0 END)`,
        })
        .from(downloads)
        .where(and(eq(downloads.userId, userId), live()))
        .groupBy(downloads.status)
      const counts: Partial<Record<DownloadStatus, number>> = {}
      let total = 0
      let downloadBps = 0
      let storageUploadBps = 0
      for (const row of rows) {
        counts[row.status as DownloadStatus] = row.value
        total += row.value
        downloadBps += Number(row.runningBps ?? 0)
        storageUploadBps += Number(row.runningUploadBps ?? 0)
      }
      return { counts, total, downloadBps, storageUploadBps }
    },
    async update(userId, id, expectedUpdatedAt, patch) {
      const { spec, leftOutFiles: _leftOutFiles, ...values } = patch
      const updatedAt = nextRevision(expectedUpdatedAt)
      const failureCode = 'error' in values && !('failureCode' in values) ? { failureCode: null } : {}
      const rows = await db
        .update(downloads)
        .set({ ...instantsOf(values), ...failureCode, specJson: spec ? JSON.stringify(spec) : undefined, updatedAt })
        .where(
          and(
            eq(downloads.userId, userId),
            eq(downloads.id, id),
            eq(downloads.updatedAt, Date.parse(expectedUpdatedAt)),
            live(),
          ),
        )
        .returning()
      return rows[0] ? mapDownload(rows[0]) : null
    },
    async recordLeftOutFiles(id, files) {
      await db
        .update(downloads)
        .set({
          leftOutFilesJson: JSON.stringify(files),
          updatedAt: sql`max(${Date.now()}, ${downloads.updatedAt} + 1)`,
        })
        .where(and(eq(downloads.id, id), live()))
    },
    async forgetRequester(requestId) {
      await db.update(downloads).set({ forUserId: null }).where(eq(downloads.requestId, requestId))
    },
    async forgetMember(userId) {
      await db.update(downloads).set({ forUserId: null }).where(eq(downloads.forUserId, userId))
    },
    async delete(userId, id, expectedUpdatedAt) {
      const now = Date.now()
      const rows = await db
        .update(downloads)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(downloads.userId, userId),
            eq(downloads.id, id),
            eq(downloads.updatedAt, Date.parse(expectedUpdatedAt)),
            live(),
          ),
        )
        .returning({ id: downloads.id })
      return rows.length === 1
    },
    async listForRequest(requestId) {
      const rows = await db
        .select()
        .from(downloads)
        .where(and(eq(downloads.requestId, requestId), live()))
        .orderBy(desc(downloads.createdAt))
      return rows.map(mapDownload)
    },
    async countByIndexerSince(since) {
      const rows = await db
        .select({ indexerId: downloads.indexerId, value: count() })
        .from(downloads)
        .where(and(isNotNull(downloads.indexerId), gte(downloads.createdAt, Date.parse(since))))
        .groupBy(downloads.indexerId)
      return Object.fromEntries(rows.flatMap((row) => (row.indexerId ? [[row.indexerId, row.value]] : [])))
    },
    async listByIdempotencyPrefix(userId, prefix, statuses) {
      const rows = await db
        .select()
        .from(downloads)
        .where(
          and(
            eq(downloads.userId, userId),
            sql`substr(${downloads.idempotencyKey}, 1, ${prefix.length}) = ${prefix}`,
            statuses ? inArray(downloads.status, [...statuses]) : undefined,
            live(),
          ),
        )
        .orderBy(desc(downloads.createdAt))
      return rows.map(mapDownload)
    },
    async listAll(filter) {
      const where = and(
        adminFilter(filter),
        filter.statuses ? inArray(downloads.status, [...filter.statuses]) : undefined,
      )
      const [rows, totals] = await Promise.all([
        db
          .select({ download: downloads, ownerName: user.name })
          .from(downloads)
          .innerJoin(user, eq(user.id, downloads.userId))
          .where(where)
          .orderBy(desc(downloads.createdAt), desc(downloads.id))
          .limit(filter.pageSize)
          .offset((filter.page - 1) * filter.pageSize),
        db.select({ value: count() }).from(downloads).where(where),
      ])
      return {
        items: rows.map((row) => ({ ...mapDownload(row.download), ownerName: row.ownerName })),
        total: totals[0]?.value ?? 0,
      }
    },
    async findOwnedById(id) {
      const rows = await db
        .select({ download: downloads, ownerName: user.name })
        .from(downloads)
        .innerJoin(user, eq(user.id, downloads.userId))
        .where(and(eq(downloads.id, id), live()))
        .limit(1)
      const row = rows[0]
      return row ? { ...mapDownload(row.download), ownerName: row.ownerName } : null
    },
    async countByStatus(filter) {
      const rows = await db
        .select({ status: downloads.status, value: count() })
        .from(downloads)
        .where(adminFilter(filter))
        .groupBy(downloads.status)
      return Object.fromEntries(rows.map((row) => [row.status, row.value])) as Partial<Record<DownloadStatus, number>>
    },
    async activityByDownloader(since) {
      const unfinished = sql`${downloads.status} NOT IN ('completed', 'failed', 'canceled')`
      const active = sql`${downloads.status} IN ('submitted', 'running', 'pausing', 'paused', 'resuming')`
      const rows = await db
        .select({
          downloaderId: downloads.downloaderId,
          activeCount: sql<number>`sum(CASE WHEN ${active} THEN 1 ELSE 0 END)`,
          unfinishedCount: sql<number>`sum(CASE WHEN ${unfinished} THEN 1 ELSE 0 END)`,
          downloadBps: sql<number>`sum(CASE WHEN ${downloads.status} = 'running' THEN ${downloads.downloadBps} ELSE 0 END)`,
          weekBytes: sql<number>`sum(CASE WHEN coalesce(${downloads.completedAt}, ${downloads.updatedAt}) >= ${Date.parse(since)} THEN ${downloads.downloadedBytes} ELSE 0 END)`,
        })
        .from(downloads)
        .where(live())
        .groupBy(downloads.downloaderId)
      return rows.map((row) => ({
        downloaderId: row.downloaderId,
        activeCount: Number(row.activeCount ?? 0),
        unfinishedCount: Number(row.unfinishedCount ?? 0),
        downloadBps: Number(row.downloadBps ?? 0),
        weekBytes: Number(row.weekBytes ?? 0),
      }))
    },
    async failUnfinished(downloaderId, error, now) {
      const rows = await db
        .update(downloads)
        .set({
          status: 'failed',
          error,
          failureCode: null,
          downloadBps: 0,
          storageUploadBps: 0,
          updatedAt: Date.parse(now),
        })
        .where(and(eq(downloads.downloaderId, downloaderId), notInArray(downloads.status, FINISHED_STATUSES), live()))
        .returning()
      return rows.map(mapDownload)
    },
  }
}

const requesterId = sql`coalesce(${downloads.forUserId}, ${downloads.userId})`

function adminFilter(filter: AdminDownloadFilter): SQL | undefined {
  return and(
    live(),
    filter.downloaderId ? eq(downloads.downloaderId, filter.downloaderId) : undefined,
    filter.requesterId ? sql`${requesterId} = ${filter.requesterId}` : undefined,
  )
}

const FINISHED_STATUSES: DownloadRecord['status'][] = [...FINISHED_DOWNLOAD_STATUSES]

function live() {
  return isNull(downloads.deletedAt)
}

function nextRevision(previous: string): number {
  const now = Date.now()
  const previousTime = Date.parse(previous)
  return Number.isNaN(previousTime) ? now : Math.max(now, previousTime + 1)
}

type Instants = Pick<
  DownloadRecord,
  'createdAt' | 'updatedAt' | 'completedAt' | 'suspensionCreatedAt' | 'cancellationCreatedAt'
>

function instantsOf(values: Partial<Omit<DownloadRecord, 'spec'>>): Partial<typeof downloads.$inferInsert> {
  const stored: Partial<Record<keyof Instants, number | null>> = {}
  for (const key of [
    'createdAt',
    'updatedAt',
    'completedAt',
    'suspensionCreatedAt',
    'cancellationCreatedAt',
  ] as const) {
    if (key in values) stored[key] = msOrNull(values[key])
  }
  return { ...values, ...stored } as Partial<typeof downloads.$inferInsert>
}

function msOrNull(value: string | null | undefined): number | null {
  return value ? Date.parse(value) : null
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString()
}

function mapDownload(row: typeof downloads.$inferSelect): DownloadRecord {
  const { specJson, leftOutFilesJson, deletedAt: _deletedAt, ...rest } = row
  return {
    ...rest,
    leftOutFiles: readJson<LeftOutFile[]>(leftOutFilesJson, 'left-out files'),
    stage: row.status === 'canceled' ? null : row.stage,
    spec: readJson<DownloadRecord['spec']>(specJson, 'a spec'),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    completedAt: isoOrNull(row.completedAt),
    suspensionCreatedAt: isoOrNull(row.suspensionCreatedAt),
    cancellationCreatedAt: isoOrNull(row.cancellationCreatedAt),
  }
}

function readJson<T>(json: string, what: string): T {
  try {
    return JSON.parse(json) as T
  } catch (error) {
    throw new Error(`A stored download holds ${what} that cannot be read.`, { cause: error })
  }
}

function toRow(record: DownloadRecord): typeof downloads.$inferInsert {
  const { spec, leftOutFiles, ...row } = record
  return {
    ...row,
    specJson: JSON.stringify(spec),
    leftOutFilesJson: JSON.stringify(leftOutFiles),
    createdAt: Date.parse(record.createdAt),
    updatedAt: Date.parse(record.updatedAt),
    completedAt: msOrNull(record.completedAt),
    suspensionCreatedAt: msOrNull(record.suspensionCreatedAt),
    cancellationCreatedAt: msOrNull(record.cancellationCreatedAt),
  }
}

function pausedBefore(before: number) {
  return and(inArray(downloads.status, ['pausing', 'paused']), lt(downloads.suspensionCreatedAt, before), live())
}

function autoRoutedQueue(downloaderId?: string) {
  return and(
    downloaderId === undefined ? undefined : eq(downloads.downloaderId, downloaderId),
    eq(downloads.status, 'queued'),
    eq(downloads.isAutoRouted, true),
    isNull(downloads.downloaderNodeId),
    live(),
  )
}

export function expiredPauses(db: Db, now: number, pauseLimitMinutes: number) {
  return db
    .select({ id: downloads.id })
    .from(downloads)
    .where(pausedBefore(now - pauseLimitMinutes * 60_000))
    .limit(1)
}

export function queuedHostedDownloads(db: Db) {
  return db
    .select({ id: downloads.id })
    .from(downloads)
    .innerJoin(downloaders, eq(downloaders.id, downloads.downloaderId))
    .where(
      and(
        autoRoutedQueue(),
        eq(downloaders.kind, HOSTED_DOWNLOADER_KIND),
        eq(downloaders.isEnabled, true),
        isNull(downloaders.deletedAt),
      ),
    )
    .limit(1)
}
