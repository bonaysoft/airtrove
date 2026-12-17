import { storageScanSnapshotEntries as entries, jobs, storageScanSnapshots as snapshots } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { and, eq, exists, gt, inArray, isNotNull, isNull, ne, or, type SQL, sql } from 'drizzle-orm'
import type { LibraryCatalog, ScanIndexDuplicate, ScanIndexEntry } from '../ports'
import type { Db } from './jf'

const MAX_PARAMETER_BYTES = 1_900_000
type StagedEntry = { id: string; path: string; fileJson: string | null }

function jsonPages(values: readonly unknown[]) {
  const pages: string[] = []
  const encoder = new TextEncoder()
  let page: string[] = []
  let bytes = 2
  for (const value of values) {
    const json = JSON.stringify(value)
    const size = encoder.encode(json).byteLength + 1
    if (size + 2 > MAX_PARAMETER_BYTES) throw new Error('Storage scan entry exceeds the D1 size limit.')
    if (bytes + size > MAX_PARAMETER_BYTES) {
      pages.push(`[${page.join(',')}]`)
      page = []
      bytes = 2
    }
    page.push(json)
    bytes += size
  }
  if (page.length) pages.push(`[${page.join(',')}]`)
  return pages
}

function activeScan(storageId: string, scanId: string, now: number) {
  return and(
    eq(jobs.id, scanId),
    eq(jobs.kind, 'storage_scan'),
    eq(jobs.dedupeKey, storageId),
    eq(jobs.status, 'running'),
    gt(jobs.leaseExpiresAt, now),
    isNull(jobs.deletedAt),
    sql`coalesce(json_extract(${jobs.payload}, '$.cancelRequested'), 0) = 0`,
  )
}

function staged(db: Db, storageId: string, scanId: string, now: number) {
  return and(
    eq(snapshots.storageId, storageId),
    eq(snapshots.scanId, scanId),
    isNull(snapshots.checkpoint),
    isNull(snapshots.deletedAt),
    exists(
      db
        .select({ id: jobs.id })
        .from(jobs)
        .where(activeScan(storageId, scanId, now)),
    ),
  )
}

function committed(storageId: string, scope: string) {
  return and(
    eq(snapshots.storageId, storageId),
    eq(snapshots.scope, scope),
    isNotNull(snapshots.checkpoint),
    isNull(snapshots.deletedAt),
  )
}

function insertEntries(db: Db, target: SQL | undefined, input: readonly ScanIndexEntry[], now: number) {
  const remoteId = sql<string>`json_extract(item.value, '$.id')`
  const path = sql<string>`json_extract(item.value, '$.path')`
  const fileJson = sql<string | null>`json_extract(item.value, '$.file')`
  return jsonPages(input).map((page) =>
    db.insert(entries).select(
      db
        .selectDistinct({
          snapshotId: snapshots.id,
          remoteId: remoteId.as('remote_id'),
          path: path.as('path'),
          fileJson: fileJson.as('file_json'),
          createdAt: sql<number>`${now}`.as('created_at'),
          updatedAt: sql<number>`${now}`.as('updated_at'),
          deletedAt: sql<null>`null`.as('deleted_at'),
        })
        .from(snapshots)
        .crossJoin(sql`json_each(${page}) as item`)
        .leftJoin(
          entries,
          and(
            eq(entries.snapshotId, snapshots.id),
            eq(entries.remoteId, remoteId),
            eq(entries.path, path),
            sql`${entries.fileJson} is ${fileJson}`,
          ),
        )
        .where(and(target, isNull(entries.remoteId))),
    ),
  )
}

async function stagedEntries(db: Db, target: SQL | undefined, input: readonly ScanIndexEntry[]) {
  const queries = [
    { column: entries.remoteId, values: new Set(input.map(({ id }) => id)) },
    { column: entries.path, values: new Set(input.map(({ path }) => path)) },
  ].flatMap(({ column, values }) =>
    jsonPages([...values]).map((page) =>
      db
        .select({ id: entries.remoteId, path: entries.path, fileJson: entries.fileJson })
        .from(snapshots)
        .innerJoin(entries, eq(entries.snapshotId, snapshots.id))
        .where(and(target, isNull(entries.deletedAt), inArray(column, sql`(select value from json_each(${page}))`))),
    ),
  )
  return new Map((await Promise.all(queries)).flat().map((entry) => [entry.id, entry]))
}

export function createScanIndex(db: Db): NonNullable<LibraryCatalog['scanIndex']> {
  return {
    async read(storageId, scope, query) {
      const filter = !query
        ? undefined
        : 'after' in query
          ? gt(entries.path, query.after)
          : 'ids' in query
            ? inArray(entries.remoteId, sql`(select value from json_each(${JSON.stringify(query.ids)}))`)
            : inArray(entries.path, sql`(select value from json_each(${JSON.stringify(query.paths)}))`)
      const target = committed(storageId, scope)
      const [[snapshot], rows] = await db.batch([
        db.select({ checkpoint: snapshots.checkpoint }).from(snapshots).where(target),
        db
          .select({ id: entries.remoteId, path: entries.path, fileJson: entries.fileJson })
          .from(snapshots)
          .innerJoin(entries, eq(entries.snapshotId, snapshots.id))
          .where(and(target, isNull(entries.deletedAt), filter))
          .orderBy(entries.path)
          .limit(query && 'limit' in query ? query.limit : -1),
      ])
      if (snapshot?.checkpoint == null) return null
      return {
        checkpoint: snapshot.checkpoint,
        entries: rows.map(({ id, path, fileJson }) =>
          fileJson === null ? { id, path } : { id, path, file: JSON.parse(fileJson) },
        ),
      }
    },

    async stage(storageId, scanId, input) {
      const now = Date.now()
      const target = staged(db, storageId, scanId, now)
      const held = await stagedEntries(db, target, input)
      const candidates = new Map(held)
      for (const { id, path, file } of input) {
        const fileJson = file ? JSON.stringify(file) : null
        const prior = candidates.get(id)
        if (prior && (prior.path !== path || prior.fileJson !== fileJson))
          throw new Error('Storage scan returned conflicting entries for the same remote ID.')
        candidates.set(id, { id, path, fileJson })
      }
      const byPath = new Map<string, StagedEntry>()
      for (const entry of candidates.values()) {
        const prior = byPath.get(entry.path)
        if (prior && (prior.fileJson === null || entry.fileJson === null))
          throw new Error('Storage scan returned conflicting entries at a folder path.')
        if (!prior || entry.id < prior.id) byPath.set(entry.path, entry)
      }
      const dropped: ScanIndexDuplicate[] = []
      for (const { id, path } of candidates.values()) {
        const keptId = byPath.get(path)!.id
        if (keptId !== id) dropped.push({ path, keptId, droppedId: id })
      }
      const displaced = dropped.flatMap(({ droppedId }) => (held.has(droppedId) ? [droppedId] : []))
      const kept = input.filter(({ id, path }) => !held.has(id) && byPath.get(path)?.id === id)
      const [saved] = await db.batch([
        db
          .insert(snapshots)
          .select(
            db
              .select({
                id: sql<string>`${generateUuidV7(now)}`.as('id'),
                scanId: jobs.id,
                storageId: jobs.dedupeKey,
                scope: sql<null>`null`.as('scope'),
                checkpoint: sql<null>`null`.as('checkpoint'),
                createdAt: sql<number>`${now}`.as('created_at'),
                updatedAt: sql<number>`${now}`.as('updated_at'),
                deletedAt: sql<null>`null`.as('deleted_at'),
              })
              .from(jobs)
              .where(activeScan(storageId, scanId, now)),
          )
          .onConflictDoUpdate({
            target: snapshots.scanId,
            targetWhere: isNull(snapshots.deletedAt),
            set: { updatedAt: now },
            setWhere: target,
          })
          .returning({ id: snapshots.id }),
        ...jsonPages(displaced).map((page) =>
          db
            .delete(entries)
            .where(
              and(
                inArray(entries.snapshotId, db.select({ id: snapshots.id }).from(snapshots).where(target)),
                inArray(entries.remoteId, sql`(select value from json_each(${page}))`),
              ),
            ),
        ),
        ...insertEntries(db, target, kept, now),
      ])
      if (!saved.length) throw new Error('Storage scan is no longer active.')
      return dropped
    },

    async commit(storageId, scanId, scope, checkpoint) {
      const now = Date.now()
      const target = staged(db, storageId, scanId, now)
      const [, published] = await db.batch([
        db
          .delete(snapshots)
          .where(
            and(
              eq(snapshots.storageId, storageId),
              or(isNull(snapshots.scanId), ne(snapshots.scanId, scanId)),
              exists(db.select({ id: snapshots.id }).from(snapshots).where(target)),
            ),
          ),
        db.update(snapshots).set({ scope, checkpoint, updatedAt: now }).where(target).returning({ id: snapshots.id }),
      ])
      if (!published.length) throw new Error('Storage scan cannot publish this index.')
    },

    async advance(storageId, scope, expectedCheckpoint, checkpoint, upserts, removedIds) {
      const target = and(committed(storageId, scope), eq(snapshots.checkpoint, expectedCheckpoint))
      const snapshot = db.select({ id: snapshots.id }).from(snapshots).where(target)
      const now = Date.now()
      const ids = [...removedIds, ...upserts.map(({ id }) => id)]
      const removals = jsonPages(ids).map((page) =>
        db
          .delete(entries)
          .where(
            and(
              inArray(entries.snapshotId, snapshot),
              inArray(entries.remoteId, sql`(select value from json_each(${page}))`),
            ),
          ),
      )
      const [current] = await db.batch([
        snapshot,
        ...removals,
        ...insertEntries(db, target, upserts, now),
        db.update(snapshots).set({ checkpoint, updatedAt: now }).where(target),
      ])
      if (!current.length) throw new Error('Storage scan checkpoint is stale.')
    },

    async invalidate(storageId) {
      await db.delete(snapshots).where(eq(snapshots.storageId, storageId))
    },
  }
}
