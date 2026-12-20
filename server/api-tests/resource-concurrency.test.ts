import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { createDb } from '@server/db/client'
import { createDownloadersRepo, createIndexersRepo } from '@server/modules/acquisition/wiring'
import { createMetadataSourcesRepos } from '@server/modules/metadata/wiring'
import { enqueueJob, latestJob, recoverJobs } from '@server/modules/platform'
import { plainSealer } from '@server/modules/platform/testing'
import { createJobsRepo } from '@server/modules/platform/wiring'
import {
  ConnectorNotFoundError,
  enqueueConnectorSync,
  getConnectorSyncJob,
} from '@server/modules/subscriptions/usecases/connectors'
import { expect, it, vi } from 'vitest'

it('recovers an expired connector sync lease and rejects stale completion', async () => {
  const repo = createJobsRepo(createDb(env))
  const userId = crypto.randomUUID()
  const connectorId = crypto.randomUUID()
  await insertUser(userId)
  await insertConnector(connectorId, userId)
  const send = vi.fn(async () => undefined)
  const deps = { jobsRepo: repo, jobQueue: { send } }
  const input = {
    kind: 'subscription_check' as const,
    dedupeKey: `${userId}:connector-sync-once`,
    payload: { userId, connectorId, requestHash: 'request-hash' },
    requestedByUserId: userId,
  }
  const minute = 60_000
  const { job, created } = await enqueueJob(deps, input, 0)
  expect(created).toBe(true)
  expect(await enqueueJob(deps, input, 0)).toMatchObject({ created: false, job: { id: job.id } })
  await expect(recoverJobs(deps, 'subscription_check', 11 * minute)).resolves.toBe(1)
  expect(send).toHaveBeenCalledWith(job.id, undefined)
  expect(await repo.claim(job.id, 'expired-worker', 0, minute)).not.toBeNull()
  expect(await repo.claim(job.id, 'early-worker', minute / 2, 5 * minute)).toBeNull()
  expect(await repo.claim(job.id, 'recovery-worker', 2 * minute, 7 * minute)).not.toBeNull()
  expect(await repo.renew(job.id, 'recovery-worker', 6 * minute, 11 * minute)).toBe(true)
  const result = { capability: 'library.import' as const, scanned: 1, imported: 1, saved: 1, watched: 0, unmatched: 0 }
  const done = { status: 'succeeded' as const, result, error: null, now: 3 * minute }
  expect(await repo.finish(job.id, 'expired-worker', done)).toBeNull()
  expect(await repo.finish(job.id, 'recovery-worker', done)).toMatchObject({ status: 'succeeded', result })
})

it('recovers an uncertain first queue delivery with the same durable job and one atomic claim', async () => {
  const repo = createJobsRepo(createDb(env))
  const userId = crypto.randomUUID()
  const connectorId = crypto.randomUUID()
  await insertUser(userId)
  await insertConnector(connectorId, userId)
  let publicationAttempts = 0
  const deps = {
    connectorsRepo: { get: async () => ({ id: connectorId }) },
    jobsRepo: repo,
    jobQueue: {
      send: async () => {
        publicationAttempts += 1
        if (publicationAttempts === 1) throw new Error('Delivery receipt was lost.')
      },
    },
  } as never
  await expect(enqueueConnectorSync(deps, userId, connectorId, 'uncertain-delivery')).rejects.toThrow()
  const queued = await latestJob({ jobsRepo: repo }, 'subscription_check', `${userId}:uncertain-delivery`)
  const retried = await enqueueConnectorSync(deps, userId, connectorId, 'uncertain-delivery')
  expect(retried.id).toBe(queued?.id)
  const claims = await Promise.all([
    repo.claim(retried.id, 'worker-one', Date.now(), Date.now() + 300_000),
    repo.claim(retried.id, 'worker-two', Date.now(), Date.now() + 300_000),
  ])
  expect(claims.filter(Boolean)).toHaveLength(1)
})

it('keeps health snapshots monotonic when older probes finish last', async () => {
  const db = createDb(env)
  const userId = crypto.randomUUID()
  const downloaderId = crypto.randomUUID()
  const indexerId = crypto.randomUUID()
  const sourceId = crypto.randomUUID()
  const createdAt = '2026-08-04T00:00:00.000Z'
  await insertUser(userId)
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO downloaders (id, description, kind, endpoint, credentials_encrypted, options_json, is_enabled, health_status, created_at, updated_at) VALUES (?, 'Downloader', 'agent', 'https://agent.test', 'sealed:{}', '{}', 1, 'unknown', ?, ?)`,
    ).bind(downloaderId, Date.parse(createdAt), Date.parse(createdAt)),
    env.DB.prepare(
      `INSERT INTO indexers (id, description, kind, endpoint, credentials_encrypted, options_json, is_enabled, health_status, created_at, updated_at) VALUES (?, 'Indexer', 'prowlarr', 'https://prowlarr.test', 'sealed:{}', '{}', 1, 'unknown', ?, ?)`,
    ).bind(indexerId, Date.parse(createdAt), Date.parse(createdAt)),
    env.DB.prepare(
      `INSERT INTO metadata_sources (id, description, provider, role, connection, options, is_enabled, created_at, updated_at) VALUES (?, 'Source', 'tmdb', 'primary', 'proxy', '{}', 1, ?, ?)`,
    ).bind(sourceId, Date.parse(createdAt), Date.parse(createdAt)),
  ])
  const newer = { status: 'online' as const, message: 'newer', checkedAt: '2026-08-04T00:02:00.000Z' }
  const older = { status: 'offline' as const, message: 'older', checkedAt: '2026-08-04T00:01:00.000Z' }
  const downloaderRepo = createDownloadersRepo(db, plainSealer)
  const indexerRepo = createIndexersRepo(db, plainSealer)
  const sourceRepo = createMetadataSourcesRepos(db, plainSealer).mediaSourcesRepo
  await downloaderRepo.setHealth(downloaderId, newer)
  await downloaderRepo.setHealth(downloaderId, older)
  await indexerRepo.setHealth(indexerId, newer)
  await indexerRepo.setHealth(indexerId, older)
  await sourceRepo.setHealth(sourceId, newer)
  await sourceRepo.setHealth(sourceId, older)
  expect(await downloaderRepo.get(downloaderId)).toMatchObject({
    healthStatus: 'online',
    healthMessage: 'newer',
  })
  expect(await indexerRepo.get(indexerId)).toMatchObject({ healthStatus: 'online', healthMessage: 'newer' })
  expect(await sourceRepo.get(sourceId)).toMatchObject({ healthStatus: 'online', healthMessage: 'newer' })
})

it('keeps a connector sync to the member who owns the connector', async () => {
  const deps = createDeps({ ...env, JOBS: { send: async () => undefined } } as never)
  const ownerId = crypto.randomUUID()
  const otherId = crypto.randomUUID()
  const connectorId = crypto.randomUUID()
  await insertUser(ownerId)
  await insertUser(otherId)
  await insertConnector(connectorId, ownerId)
  await expect(enqueueConnectorSync(deps, otherId, connectorId, 'wrong-owner')).rejects.toBeInstanceOf(
    ConnectorNotFoundError,
  )
  const job = await enqueueConnectorSync(deps, ownerId, connectorId, 'owner')
  expect(await getConnectorSyncJob(deps, ownerId, job.id)).toMatchObject({ id: job.id, connectorId })
  expect(await getConnectorSyncJob(deps, otherId, job.id)).toBeNull()
})

async function insertUser(id: string) {
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, 'Concurrent user', 'user', 0, ?, ?)`,
  )
    .bind(id, now, now)
    .run()
}

async function insertConnector(id: string, userId: string) {
  await env.DB.prepare(
    `INSERT INTO connectors (id, user_id, kind, external_account_id, display_name, created_at, updated_at) VALUES (?, ?, 'douban', ?, 'Concurrent connector', 1785801600000, 1785801600000)`,
  )
    .bind(id, userId, `external-${id}`)
    .run()
}

it('shares backoff and rejects stale probes across workers [spec: indexing/indexers/probe-lease]', async () => {
  const db = createDb(env)
  const repo = createIndexersRepo(db, plainSealer)
  const other = createIndexersRepo(db, plainSealer)
  const input = {
    kind: 'knaben' as const,
    endpoint: 'https://cooldown.test',
    credentials: {},
    options: {},
    enabled: true,
  }
  const row = await repo.create(input)
  const now = Date.now()
  expect(await repo.recordResult(row, false, now)).toEqual({ failures: 1, retryAt: 0 })
  expect(await repo.recordResult(row, false, now)).toEqual({ failures: 2, retryAt: now + 30000 })
  const cooling = (await other.get(row.id))!
  expect(cooling.recovery).toEqual({ failures: 2, retryAt: now + 30000 })
  const until = now + 180000
  expect((await Promise.all([repo.claimRetry(cooling, until), other.claimRetry(cooling, until)])).sort()).toEqual([
    false,
    true,
  ])
  const lease = (await repo.get(row.id))!
  expect(await repo.recordResult(lease, false, now + 31000)).toEqual({ failures: 3, retryAt: now + 91000 })
  expect(await repo.recordResult(lease, true, now + 32000)).toBeNull()
  const failed = (await repo.get(row.id))!
  expect(await repo.recordResult(failed, true, now + 92000)).toEqual({ failures: 0, retryAt: 0 })
  await repo.update(row.id, { ...input, endpoint: 'https://changed.test' }, row.updatedAt)
  expect(await other.recordResult(row, false, now + 93000)).toBeNull()
  expect((await repo.get(row.id))?.recovery).toEqual({ failures: 0, retryAt: 0 })
})
