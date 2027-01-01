import type { createDb } from '@server/db/client'
import { jobs } from '@server/db/schema'
import { and, asc, count, desc, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Job, JobsRepo } from '../ports'
import { STALLED_AFTER_MS } from '../usecases/jobs'

type Db = ReturnType<typeof createDb>

const UNFINISHED = ['queued', 'running'] as const
const FINISHED = ['succeeded', 'failed'] as const

const live = isNull(jobs.deletedAt)

export function createJobsRepo(db: Db): JobsRepo {
  const heldBy = (id: string, owner: string) =>
    and(eq(jobs.id, id), live, eq(jobs.status, 'running'), eq(jobs.leaseOwner, owner))

  return {
    async replaceActivePayload(id, expected, next, owner) {
      const [row] = await db
        .update(jobs)
        .set({ payload: JSON.stringify(next) })
        .where(
          and(
            owner ? heldBy(id, owner) : and(eq(jobs.id, id), live, inArray(jobs.status, UNFINISHED)),
            eq(jobs.payload, JSON.stringify(expected)),
          ),
        )
        .returning()
      return row ? toJob(row) : null
    },

    async reportProgress(id, owner, progress, now) {
      const [row] = await db
        .update(jobs)
        .set({ progress: toJson(progress), updatedAt: now })
        .where(heldBy(id, owner))
        .returning()
      return row ? toJob(row) : null
    },

    async insert(job) {
      const inserted = await db.insert(jobs).values(toRow(job)).onConflictDoNothing().returning({ id: jobs.id })
      return inserted.length === 1
    },

    async get(id) {
      const [row] = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.id, id), live))
        .limit(1)
      return row ? toJob(row) : null
    },

    async list(input) {
      const where = and(eq(jobs.kind, input.kind), live)
      const [rows, totals] = await Promise.all([
        db
          .select()
          .from(jobs)
          .where(where)
          .orderBy(
            ...(input.kind === 'storage_scan' ? [desc(inArray(jobs.status, UNFINISHED))] : []),
            desc(jobs.createdAt),
            desc(jobs.id),
          )
          .limit(input.pageSize)
          .offset((input.page - 1) * input.pageSize),
        db.select({ total: count() }).from(jobs).where(where),
      ])
      return { items: rows.map(toJob), total: totals[0]?.total ?? 0 }
    },

    async listRecentByKeys(kind, keys, limit) {
      const [first, ...rest] = keys.map((key) =>
        db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, kind), eq(jobs.dedupeKey, key), live))
          .orderBy(desc(jobs.createdAt), desc(jobs.id))
          .limit(limit),
      )
      if (!first) return []
      return (await db.batch([first, ...rest])).flat().map(toJob)
    },

    async listUnfinished(kind, limit) {
      const rows = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.kind, kind), inArray(jobs.status, UNFINISHED), live))
        .orderBy(asc(jobs.createdAt))
        .limit(limit)
      return rows.map(toJob)
    },

    async claim(id, owner, now, leaseExpiresAt) {
      const [row] = await db
        .update(jobs)
        .set({
          status: 'running',
          attempts: sql`${jobs.attempts} + 1`,
          leaseOwner: owner,
          leaseExpiresAt,
          startedAt: sql`coalesce(${jobs.startedAt}, ${now})`,
          updatedAt: now,
        })
        .where(
          and(
            eq(jobs.id, id),
            live,
            or(
              and(eq(jobs.status, 'queued'), lte(jobs.runAfter, now)),
              and(eq(jobs.status, 'running'), lt(jobs.leaseExpiresAt, now)),
            ),
          ),
        )
        .returning()
      return row ? toJob(row) : null
    },

    async renew(id, owner, now, leaseExpiresAt) {
      const renewed = await db
        .update(jobs)
        .set({ leaseExpiresAt, updatedAt: now })
        .where(heldBy(id, owner))
        .returning({ id: jobs.id })
      return renewed.length === 1
    },

    async requeue(id, owner, patch) {
      const [row] = await db
        .update(jobs)
        .set({
          status: 'queued',
          runAfter: patch.runAfter,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: patch.now,
          ...(patch.resetAttempts ? { attempts: 0 } : {}),
          ...(patch.progress === undefined ? {} : { progress: toJson(patch.progress) }),
        })
        .where(heldBy(id, owner))
        .returning()
      return row ? toJob(row) : null
    },

    async finish(id, owner, patch) {
      const [row] = await db
        .update(jobs)
        .set({
          status: patch.status,
          result: toJson(patch.result),
          error: patch.error,
          leaseOwner: null,
          leaseExpiresAt: null,
          finishedAt: patch.now,
          updatedAt: patch.now,
          ...(patch.progress === undefined ? {} : { progress: toJson(patch.progress) }),
        })
        .where(heldBy(id, owner))
        .returning()
      return row ? toJob(row) : null
    },

    async failQueued(id, error, now) {
      const failed = await db
        .update(jobs)
        .set({ status: 'failed', error, finishedAt: now, updatedAt: now })
        .where(and(eq(jobs.id, id), live, eq(jobs.status, 'queued')))
        .returning({ id: jobs.id })
      return failed.length === 1
    },

    async purgeFinished(kinds, createdBefore) {
      if (kinds.length === 0) return 0
      const purged = await db
        .delete(jobs)
        .where(and(inArray(jobs.kind, [...kinds]), inArray(jobs.status, FINISHED), lt(jobs.createdAt, createdBefore)))
        .returning({ id: jobs.id })
      return purged.length
    },
  }
}

function toJson(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value)
}

function fromJson(value: string | null): unknown {
  return value === null ? null : JSON.parse(value)
}

function toRow(job: Job): typeof jobs.$inferInsert {
  return { ...job, payload: JSON.stringify(job.payload), progress: toJson(job.progress), result: toJson(job.result) }
}

function toJob({ deletedAt: _deletedAt, ...row }: typeof jobs.$inferSelect): Job {
  return { ...row, payload: JSON.parse(row.payload), progress: fromJson(row.progress), result: fromJson(row.result) }
}

export function stalledEvents(db: Db, now: number) {
  return db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        live,
        eq(jobs.kind, 'event_delivery'),
        or(
          and(eq(jobs.status, 'queued'), lte(jobs.runAfter, now - STALLED_AFTER_MS)),
          and(eq(jobs.status, 'running'), or(isNull(jobs.leaseExpiresAt), lt(jobs.leaseExpiresAt, now))),
        ),
      ),
    )
    .limit(1)
}
