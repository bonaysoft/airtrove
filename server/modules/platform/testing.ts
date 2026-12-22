import { SECRET_SITE_SETTING_KEYS, type SiteSettingKey, type SiteSettingValues } from '@shared/settings'
import type {
  Job,
  JobQueue,
  JobsRepo,
  Leases,
  SecretSealer,
  SiteSettingRow,
  SiteSettings,
  SiteSettingsRepo,
} from './ports'
import { createSiteSettings } from './usecases/site-settings'

const SECRET_KEYS: ReadonlySet<SiteSettingKey> = new Set(SECRET_SITE_SETTING_KEYS)

export function createMemorySiteSettingsRepo(): SiteSettingsRepo & { rows: Map<SiteSettingKey, SiteSettingRow> } {
  const rows = new Map<SiteSettingKey, SiteSettingRow>()
  return {
    rows,
    async getMany(keys) {
      return keys.flatMap((key) => rows.get(key) ?? [])
    },
    async put(row) {
      rows.set(row.key, row)
    },
    async putIfAbsent(row) {
      const stored = rows.get(row.key) ?? row
      rows.set(row.key, stored)
      return stored
    },
    async raise(key, value) {
      const stored = rows.get(key)
      if (stored && Number(stored.value) >= value) return
      rows.set(key, { key, value: JSON.stringify(value), valueEncrypted: null })
    },
    async patch(key, fields) {
      const stored = JSON.parse(rows.get(key)?.value ?? '{}') as object
      rows.set(key, { key, value: JSON.stringify({ ...stored, ...fields }), valueEncrypted: null })
    },
    async delete(keys) {
      for (const key of keys) rows.delete(key)
    },
  }
}

export const plainSealer: SecretSealer = {
  seal: async (value) => `sealed:${JSON.stringify(value)}`,
  open: async (envelope) => JSON.parse(envelope.replace(/^sealed:/u, '')),
  isSealed: (value) => value.startsWith('sealed:'),
}

export function createMemorySiteSettings(initial: Partial<SiteSettingValues> = {}): SiteSettings {
  const repo = createMemorySiteSettingsRepo()
  for (const [key, value] of Object.entries(initial) as Array<[SiteSettingKey, unknown]>) {
    const json = JSON.stringify(value)
    repo.rows.set(
      key,
      SECRET_KEYS.has(key)
        ? { key, value: null, valueEncrypted: `sealed:${json}` }
        : { key, value: json, valueEncrypted: null },
    )
  }
  return createSiteSettings(repo, plainSealer)
}

export function createMemoryJobsRepo(): JobsRepo & { rows: Map<string, Job> } {
  const rows = new Map<string, Job>()
  const unfinished = (job: Job) => job.status === 'queued' || job.status === 'running'
  const newestFirst = (a: Job, b: Job) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)
  const held = (id: string, owner: string) => {
    const job = rows.get(id)
    return job?.status === 'running' && job.leaseOwner === owner ? job : null
  }
  const save = (job: Job) => {
    rows.set(job.id, job)
    return structuredClone(job)
  }
  return {
    rows,
    async replaceActivePayload(id, expected, next, owner) {
      const job = owner ? held(id, owner) : rows.get(id)
      if (!job || !unfinished(job) || JSON.stringify(job.payload) !== JSON.stringify(expected)) return null
      return save({ ...job, payload: next })
    },
    async reportProgress(id, owner, progress, now) {
      const job = held(id, owner)
      return job ? save({ ...job, progress: structuredClone(progress), updatedAt: now }) : null
    },
    async insert(job) {
      if (rows.has(job.id)) return false
      const taken = [...rows.values()].some(
        (row) => row.kind === job.kind && row.dedupeKey !== null && row.dedupeKey === job.dedupeKey && unfinished(row),
      )
      if (!taken) save(structuredClone(job))
      return !taken
    },
    async get(id) {
      const job = rows.get(id)
      return job ? structuredClone(job) : null
    },
    async list({ kind, page, pageSize }) {
      const items = [...rows.values()].filter((job) => job.kind === kind).sort(newestFirst)
      if (kind === 'storage_scan') items.sort((a, b) => Number(unfinished(b)) - Number(unfinished(a)))
      return { items: structuredClone(items.slice((page - 1) * pageSize, page * pageSize)), total: items.length }
    },
    async listRecentByKeys(kind, keys, limit) {
      return structuredClone(
        keys.flatMap((key) =>
          [...rows.values()]
            .filter((job) => job.kind === kind && job.dedupeKey === key)
            .sort(newestFirst)
            .slice(0, limit),
        ),
      )
    },
    async listUnfinished(kind, limit) {
      const items = [...rows.values()].filter((job) => job.kind === kind && unfinished(job))
      return structuredClone(items.sort((a, b) => a.createdAt - b.createdAt).slice(0, limit))
    },
    async claim(id, owner, now, leaseExpiresAt) {
      const job = rows.get(id)
      if (!job) return null
      const due = job.status === 'queued' && job.runAfter <= now
      const abandoned = job.status === 'running' && (job.leaseExpiresAt ?? 0) < now
      if (!due && !abandoned) return null
      return save({
        ...job,
        status: 'running',
        attempts: job.attempts + 1,
        leaseOwner: owner,
        leaseExpiresAt,
        startedAt: job.startedAt ?? now,
        updatedAt: now,
      })
    },
    async renew(id, owner, now, leaseExpiresAt) {
      const job = held(id, owner)
      if (job) save({ ...job, leaseExpiresAt, updatedAt: now })
      return job !== null
    },
    async requeue(id, owner, patch) {
      const job = held(id, owner)
      if (!job) return null
      return save({
        ...job,
        status: 'queued',
        runAfter: patch.runAfter,
        attempts: patch.resetAttempts ? 0 : job.attempts,
        progress: patch.progress === undefined ? job.progress : (patch.progress ?? null),
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: patch.now,
      })
    },
    async finish(id, owner, patch) {
      const job = held(id, owner)
      if (!job) return null
      return save({
        ...job,
        status: patch.status,
        progress: patch.progress === undefined ? job.progress : (patch.progress ?? null),
        result: patch.result ?? null,
        error: patch.error,
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: patch.now,
        updatedAt: patch.now,
      })
    },
    async failQueued(id, error, now) {
      const job = rows.get(id)
      if (job?.status !== 'queued') return false
      save({ ...job, status: 'failed', error, finishedAt: now, updatedAt: now })
      return true
    },
    async purgeFinished(kinds, createdBefore) {
      const purged = [...rows.values()].filter(
        (job) => kinds.includes(job.kind) && !unfinished(job) && job.createdAt < createdBefore,
      )
      for (const job of purged) rows.delete(job.id)
      return purged.length
    },
  }
}

export function createMemoryJobQueue(): JobQueue & { sent: Array<{ jobId: string; delaySeconds?: number }> } {
  const sent: Array<{ jobId: string; delaySeconds?: number }> = []
  return {
    sent,
    async send(jobId, delaySeconds) {
      sent.push({ jobId, delaySeconds })
    },
  }
}

export function createMemoryLeases(): Leases & { rows: Map<string, { owner: string; expiresAt: number }> } {
  const rows = new Map<string, { owner: string; expiresAt: number }>()
  return {
    rows,
    async acquire(key, owner, now, expiresAt) {
      const lease = rows.get(key)
      if (lease && lease.expiresAt > now) return false
      rows.set(key, { owner, expiresAt })
      return true
    },
    async release(key, owner, now) {
      const lease = rows.get(key)
      if (lease?.owner === owner && lease.expiresAt > now) rows.set(key, { owner, expiresAt: now })
    },
    async purgeExpired(expiredBefore) {
      const expired = [...rows].filter(([, lease]) => lease.expiresAt < expiredBefore)
      for (const [key] of expired) rows.delete(key)
      return expired.length
    },
  }
}
