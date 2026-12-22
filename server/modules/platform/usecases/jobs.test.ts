import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Job } from '../ports'
import { createMemoryJobQueue, createMemoryJobsRepo } from '../testing'
import {
  dispatchJob,
  enqueueJob,
  JOB_LEASE_MS,
  JOB_MAX_ATTEMPTS,
  JobDispatchError,
  type JobHandler,
  type JobHandlers,
  latestJob,
  recoverJobs,
  runJob,
  wakeStalledJob,
} from './jobs'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function fixture() {
  const deps = { jobsRepo: createMemoryJobsRepo(), jobQueue: createMemoryJobQueue() }
  const scan = vi.fn<JobHandler>(async () => ({ status: 'succeeded' }))
  const handlers = { storage_scan: scan } as unknown as JobHandlers
  const stored = (id: string) => deps.jobsRepo.rows.get(id) as Job
  return { deps, scan, handlers, stored }
}

describe('enqueueJob', () => {
  it('creates a queued job that wakes nobody until it is dispatched', async () => {
    const { deps } = fixture()
    const { job, created } = await enqueueJob(
      deps,
      { kind: 'storage_scan', payload: { path: 'Movies' }, requestedByUserId: 'admin' },
      1_000,
    )
    expect(created).toBe(true)
    expect(job).toMatchObject({
      kind: 'storage_scan',
      dedupeKey: null,
      payload: { path: 'Movies' },
      status: 'queued',
      attempts: 0,
      runAfter: 1_000,
      requestedByUserId: 'admin',
      createdAt: 1_000,
    })
    expect(deps.jobQueue.sent).toEqual([])
    await dispatchJob(deps, job, 1_000)
    expect(deps.jobQueue.sent).toEqual([{ jobId: job.id, delaySeconds: undefined }])
  })

  it('keeps one unfinished job per kind and key, and a finished one as history', async () => {
    const { deps, handlers } = fixture()
    const first = await enqueueJob(deps, { kind: 'storage_scan', dedupeKey: 'a', payload: 1 }, 1)
    const again = await enqueueJob(deps, { kind: 'storage_scan', dedupeKey: 'a', payload: 2 }, 2)
    expect(again).toEqual({ job: first.job, created: false })
    expect((await enqueueJob(deps, { kind: 'subscription_check', dedupeKey: 'a', payload: 3 }, 3)).created).toBe(true)
    expect((await enqueueJob(deps, { kind: 'storage_scan', dedupeKey: 'b', payload: 4 }, 4)).created).toBe(true)
    expect((await enqueueJob(deps, { kind: 'storage_scan', payload: 5 }, 5)).created).toBe(true)
    expect((await enqueueJob(deps, { kind: 'storage_scan', payload: 6 }, 6)).created).toBe(true)

    await runJob(deps, first.job.id, handlers, () => 10)
    const next = await enqueueJob(deps, { kind: 'storage_scan', dedupeKey: 'a', payload: 7 }, 20)
    expect(next.created).toBe(true)
    expect(await latestJob(deps, 'storage_scan', 'a')).toMatchObject({ id: next.job.id })
    expect((await deps.jobsRepo.listRecentByKeys('storage_scan', ['a', 'b'], 5)).map((job) => job.payload)).toEqual([
      7, 1, 4,
    ])
    expect(await latestJob(deps, 'storage_scan', 'never')).toBeNull()
  })

  it('says so when the queue does not take the message, delaying one that is not due by up to twelve hours', async () => {
    const { deps } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    await dispatchJob(deps, { id: job.id, runAfter: 90_500 }, 0)
    await dispatchJob(deps, { id: job.id, runAfter: 7 * 24 * 60 * 60_000 }, 0)
    expect(deps.jobQueue.sent).toEqual([
      { jobId: job.id, delaySeconds: 91 },
      { jobId: job.id, delaySeconds: 43_200 },
    ])
    vi.spyOn(deps.jobQueue, 'send').mockRejectedValue(new Error('unavailable'))
    await expect(dispatchJob(deps, job, 0)).rejects.toBeInstanceOf(JobDispatchError)
  })
})

describe('runJob', () => {
  it('hands a due job to the handler of its kind and stores what came of it', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: { path: 'Movies' } }, 0)
    scan.mockResolvedValueOnce({ status: 'succeeded', result: { added: 3 }, progress: { cursor: null } })
    let clock = 100
    await runJob(deps, job.id, handlers, () => clock++)

    expect(scan).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: job.id, status: 'running', attempts: 1 }),
    )
    expect(stored(job.id)).toMatchObject({
      status: 'succeeded',
      result: { added: 3 },
      progress: { cursor: null },
      error: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      startedAt: 100,
      finishedAt: 101,
    })
    await runJob(deps, job.id, handlers)
    await runJob(deps, 'missing', handlers)
    expect(scan).toHaveBeenCalledOnce()
    expect(deps.jobQueue.sent).toEqual([])
  })

  it('sends a message that came before its job is due again for when it is', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    scan.mockResolvedValueOnce({ status: 'queued', runAfter: 120_000 })
    await runJob(deps, job.id, handlers, () => 0)
    deps.jobQueue.sent.length = 0

    await runJob(deps, job.id, handlers, () => 90_000)
    expect(scan).toHaveBeenCalledOnce()
    expect(stored(job.id)).toMatchObject({ status: 'queued', attempts: 0 })
    expect(deps.jobQueue.sent).toEqual([{ jobId: job.id, delaySeconds: 30 }])
  })

  it('stores a failure the handler reports', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    scan.mockResolvedValueOnce({ status: 'failed', error: 'The storage refused the listing.' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await runJob(deps, job.id, handlers, () => 1)
    expect(stored(job.id)).toMatchObject({ status: 'failed', error: 'The storage refused the listing.', finishedAt: 1 })
    expect(deps.jobQueue.sent).toEqual([])
  })

  it('puts a job with more to do back in the queue with its progress, and wakes it when it is due', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    scan
      .mockResolvedValueOnce({ status: 'queued', progress: { cursor: 'page-2' } })
      .mockResolvedValueOnce({ status: 'queued', runAfter: 60_000 })
    await runJob(deps, job.id, handlers, () => 10)
    expect(stored(job.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      runAfter: 10,
      progress: { cursor: 'page-2' },
      leaseOwner: null,
      startedAt: 10,
      finishedAt: null,
    })
    await runJob(deps, job.id, handlers, () => 20)
    expect(scan).toHaveBeenLastCalledWith(expect.objectContaining({ progress: { cursor: 'page-2' }, attempts: 1 }))
    expect(stored(job.id)).toMatchObject({ status: 'queued', runAfter: 60_000, progress: { cursor: 'page-2' } })
    expect(deps.jobQueue.sent).toEqual([
      { jobId: job.id, delaySeconds: undefined },
      { jobId: job.id, delaySeconds: 60 },
    ])
  })

  it('tries a job again after its handler throws, and fails it when it was started too often', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    scan.mockRejectedValue(new TypeError('D1 is unreachable'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let now = 0
    for (let attempt = 1; attempt < JOB_MAX_ATTEMPTS; attempt += 1) {
      await runJob(deps, job.id, handlers, () => now)
      expect(stored(job.id)).toMatchObject({ status: 'queued', attempts: attempt, runAfter: now + 60_000 })
      expect(deps.jobQueue.sent.at(-1)).toEqual({ jobId: job.id, delaySeconds: 60 })
      now += 60_000
    }
    await runJob(deps, job.id, handlers, () => now)
    expect(stored(job.id)).toMatchObject({ status: 'failed', error: 'D1 is unreachable', attempts: JOB_MAX_ATTEMPTS })
    expect(scan).toHaveBeenCalledTimes(JOB_MAX_ATTEMPTS)
  })

  it('takes over a job whose holder went away, once its lease expired', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    let finishFirst!: (outcome: { status: 'succeeded'; result: string }) => void
    scan.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
    const first = runJob(deps, job.id, handlers, () => 1_000)
    await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce())
    expect(stored(job.id)).toMatchObject({ status: 'running', attempts: 1, leaseExpiresAt: 1_000 + JOB_LEASE_MS })

    await runJob(deps, job.id, handlers, () => 1_000 + JOB_LEASE_MS)
    expect(scan).toHaveBeenCalledOnce()

    scan.mockResolvedValueOnce({ status: 'succeeded', result: 'second' })
    await runJob(deps, job.id, handlers, () => 1_001 + JOB_LEASE_MS)
    expect(scan).toHaveBeenCalledTimes(2)
    expect(stored(job.id)).toMatchObject({ status: 'succeeded', result: 'second', attempts: 2, startedAt: 1_000 })

    finishFirst({ status: 'succeeded', result: 'first' })
    await first
    expect(stored(job.id)).toMatchObject({ status: 'succeeded', result: 'second' })
  })

  it('fails a job as interrupted when every start ended without a word', async () => {
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 0)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let now = 0
    for (let start = 1; start <= JOB_MAX_ATTEMPTS; start += 1) {
      expect(await deps.jobsRepo.claim(job.id, `stopped-${start}`, now, now + JOB_LEASE_MS)).not.toBeNull()
      now += JOB_LEASE_MS + 1
    }
    await runJob(deps, job.id, handlers, () => now)
    expect(scan).not.toHaveBeenCalled()
    expect(stored(job.id)).toMatchObject({ status: 'failed', error: 'interrupted' })
  })

  it('renews its lease while the handler runs', async () => {
    vi.useFakeTimers()
    const { deps, scan, handlers, stored } = fixture()
    const { job } = await enqueueJob(deps, { kind: 'storage_scan', payload: null })
    let finish!: (outcome: { status: 'succeeded' }) => void
    scan.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    const started = Date.now()
    const run = runJob(deps, job.id, handlers)
    await vi.advanceTimersByTimeAsync(0)
    expect(stored(job.id).leaseExpiresAt).toBe(started + JOB_LEASE_MS)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(stored(job.id).leaseExpiresAt).toBe(started + 2 * 60_000 + JOB_LEASE_MS)
    finish({ status: 'succeeded' })
    await run
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('recoverJobs', () => {
  it('wakes a kind’s queued jobs long due and its running jobs whose lease expired', async () => {
    const { deps } = fixture()
    const create = async (kind: 'storage_scan' | 'subscription_check' = 'storage_scan') =>
      (await enqueueJob(deps, { kind, payload: null }, 0)).job
    const [lost, abandoned, held, fresh, waiting, other] = [
      await create(),
      await create(),
      await create(),
      (await enqueueJob(deps, { kind: 'storage_scan', payload: null }, 55 * 60_000)).job,
      await create(),
      await create('subscription_check'),
    ]
    const now = 60 * 60_000
    await deps.jobsRepo.claim(abandoned.id, 'stopped', 0, JOB_LEASE_MS)
    await deps.jobsRepo.claim(held.id, 'working', now - 1, now + JOB_LEASE_MS)
    await deps.jobsRepo.claim(waiting.id, 'worker', 0, JOB_LEASE_MS)
    await deps.jobsRepo.requeue(waiting.id, 'worker', { runAfter: now + 60_000, resetAttempts: true, now: 1 })

    expect(await recoverJobs(deps, 'storage_scan', now)).toBe(2)
    expect(deps.jobQueue.sent.map((message) => message.jobId).sort()).toEqual([lost.id, abandoned.id].sort())
    expect([fresh.id, other.id].some((id) => deps.jobQueue.sent.some((message) => message.jobId === id))).toBe(false)
  })
})

describe('wakeStalledJob', () => {
  it('wakes a dead or long-due queued job and leaves live, fresh, future and finished jobs alone [spec: background-tasks/stopped-scan-woken]', async () => {
    const { deps, handlers } = fixture()
    const now = 60 * 60_000
    const create = async (input: { runAfter?: number } = {}) =>
      (await enqueueJob(deps, { kind: 'storage_scan', payload: null, ...input }, input.runAfter ?? 0)).job
    const [dead, stalled, live, fresh, future, succeeded, failed] = [
      await create(),
      await create(),
      await create(),
      (await enqueueJob(deps, { kind: 'storage_scan', payload: null }, now)).job,
      await create({ runAfter: now + 60_000 }),
      await create(),
      await create(),
    ]
    await deps.jobsRepo.claim(dead.id, 'stopped-worker', 0, JOB_LEASE_MS)
    await deps.jobsRepo.claim(live.id, 'working', now - 1, now + JOB_LEASE_MS)
    await runJob(deps, succeeded.id, handlers, () => 1)
    await deps.jobsRepo.claim(failed.id, 'worker', 0, JOB_LEASE_MS)
    await deps.jobsRepo.finish(failed.id, 'worker', { status: 'failed', result: null, error: 'interrupted', now: 1 })
    deps.jobQueue.sent.length = 0

    const jobs = await Promise.all(
      [dead, stalled, live, fresh, future, succeeded, failed].map((job) => deps.jobsRepo.get(job.id)),
    )
    for (const job of jobs) await wakeStalledJob(deps, job!, now)

    expect(deps.jobQueue.sent).toEqual([
      { jobId: dead.id, delaySeconds: undefined },
      { jobId: stalled.id, delaySeconds: undefined },
    ])
    expect((await deps.jobsRepo.get(succeeded.id))?.leaseExpiresAt).toBeNull()
    expect((await deps.jobsRepo.get(failed.id))?.leaseExpiresAt).toBeNull()
  })
})
