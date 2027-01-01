import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import type { JobKind } from '@shared/jobs'
import type { Job, JobQueue, JobsRepo } from '../ports'

export const JOB_LEASE_MS = 5 * 60_000
const HEARTBEAT_MS = 60_000
export const JOB_MAX_ATTEMPTS = 4
const RETRY_DELAY_MS = 60_000
const CLOUDFLARE_QUEUES_MAX_DELAY_SECONDS = 43_200
export const STALLED_AFTER_MS = 10 * 60_000
const RECOVERY_LIMIT = 100

type JobsDeps = { jobsRepo: JobsRepo; jobQueue: JobQueue }

export class JobDispatchError extends Error {
  constructor(options?: ErrorOptions) {
    super('The job could not be sent to the queue.', options)
    this.name = 'JobDispatchError'
  }
}

export interface JobMessage {
  type: 'job'
  jobId: string
  traceparent?: string
  tracestate?: string
}

export type JobOutcome =
  | { status: 'succeeded'; result?: unknown; progress?: unknown }
  | { status: 'failed'; error: string; result?: unknown; progress?: unknown }
  | { status: 'queued'; runAfter?: number; progress?: unknown }

export type JobHandler = (job: Job) => Promise<JobOutcome>
export type JobHandlers = Record<JobKind, JobHandler>

export interface NewJob<Payload> {
  kind: JobKind
  dedupeKey?: string
  payload: Payload
  progress?: unknown
  requestedByUserId?: string | null
  runAfter?: number
}

export async function enqueueJob<Payload>(
  deps: Pick<JobsDeps, 'jobsRepo'>,
  input: NewJob<Payload>,
  now = Date.now(),
): Promise<{ job: Job<Payload>; created: boolean }> {
  const job: Job<Payload> = {
    id: generateUuidV7(now),
    kind: input.kind,
    dedupeKey: input.dedupeKey ?? null,
    payload: input.payload,
    progress: input.progress ?? null,
    status: 'queued',
    attempts: 0,
    runAfter: input.runAfter ?? now,
    leaseOwner: null,
    leaseExpiresAt: null,
    result: null,
    error: null,
    requestedByUserId: input.requestedByUserId ?? null,
    startedAt: null,
    finishedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  if (await deps.jobsRepo.insert(job)) return { job, created: true }
  const held = input.dedupeKey ? await latestJob(deps, input.kind, input.dedupeKey) : null
  if (!held) throw new Error(`The ${input.kind} job was not stored.`)
  return { job: held as Job<Payload>, created: false }
}

export interface FinishedJob<Payload, Result> {
  id?: string
  kind: JobKind
  payload: Payload
  status: 'succeeded' | 'failed'
  result?: Result
  error?: string
  requestedByUserId?: string | null
}

export async function recordFinishedJob<Payload, Result>(
  deps: Pick<JobsDeps, 'jobsRepo'>,
  input: FinishedJob<Payload, Result>,
  now = Date.now(),
): Promise<Job<Payload, never, Result>> {
  const job: Job<Payload, never, Result> = {
    id: input.id ?? generateUuidV7(now),
    kind: input.kind,
    dedupeKey: null,
    payload: input.payload,
    progress: null,
    status: input.status,
    attempts: 1,
    runAfter: now,
    leaseOwner: null,
    leaseExpiresAt: null,
    result: input.result ?? null,
    error: input.error ?? null,
    requestedByUserId: input.requestedByUserId ?? null,
    startedAt: now,
    finishedAt: now,
    createdAt: now,
    updatedAt: now,
  }
  if (!(await deps.jobsRepo.insert(job as Job))) throw new Error(`The ${input.kind} record was not stored.`)
  return job
}

export async function readJob<Payload, Result>(
  deps: Pick<JobsDeps, 'jobsRepo'>,
  kind: JobKind,
  id: string,
): Promise<Job<Payload, unknown, Result> | null> {
  const job = await deps.jobsRepo.get(id)
  return job?.kind === kind ? (job as Job<Payload, unknown, Result>) : null
}

export const recordedJobHandler: JobHandler = async () => ({
  status: 'failed',
  error: 'A recorded job is finished when it is stored and is never run.',
})

export async function latestJob(deps: Pick<JobsDeps, 'jobsRepo'>, kind: JobKind, dedupeKey: string) {
  const [job] = await deps.jobsRepo.listRecentByKeys(kind, [dedupeKey], 1)
  return job ?? null
}

export async function dispatchJob(
  deps: Pick<JobsDeps, 'jobQueue'>,
  job: Pick<Job, 'id' | 'runAfter'>,
  now = Date.now(),
) {
  const delaySeconds = Math.min(
    CLOUDFLARE_QUEUES_MAX_DELAY_SECONDS,
    Math.max(0, Math.ceil((job.runAfter - now) / 1000)),
  )
  try {
    await deps.jobQueue.send(job.id, delaySeconds || undefined)
  } catch (error) {
    throw new JobDispatchError({ cause: error })
  }
}

export async function runJob(deps: JobsDeps, id: string, handlers: JobHandlers, now: () => number = Date.now) {
  const owner = crypto.randomUUID()
  const startedAt = now()
  const job = await deps.jobsRepo.claim(id, owner, startedAt, startedAt + JOB_LEASE_MS)
  if (!job) {
    const waiting = await deps.jobsRepo.get(id)
    if (waiting?.status === 'queued' && waiting.runAfter > startedAt) await dispatchJob(deps, waiting, startedAt)
    return
  }

  let outcome: JobOutcome | 'retry'
  let errorClass: string | undefined
  if (job.attempts > JOB_MAX_ATTEMPTS) {
    outcome = { status: 'failed', error: 'interrupted' }
  } else {
    const stopHeartbeat = keepLease(deps.jobsRepo, id, owner, now)
    try {
      outcome = await handlers[job.kind](job)
    } catch (error) {
      errorClass = error instanceof Error ? error.name : 'UnknownError'
      outcome =
        job.attempts < JOB_MAX_ATTEMPTS
          ? 'retry'
          : { status: 'failed', error: error instanceof Error ? error.message : String(error) }
    } finally {
      await stopHeartbeat()
    }
  }

  const finishedAt = now()
  let stored: Job | null
  let runAfter: number | null = null
  if (outcome === 'retry') {
    runAfter = finishedAt + RETRY_DELAY_MS
    stored = await deps.jobsRepo.requeue(id, owner, { runAfter, resetAttempts: false, now: finishedAt })
  } else if (outcome.status === 'queued') {
    runAfter = outcome.runAfter ?? finishedAt
    stored = await deps.jobsRepo.requeue(id, owner, {
      runAfter,
      resetAttempts: true,
      progress: outcome.progress,
      now: finishedAt,
    })
  } else {
    stored = await deps.jobsRepo.finish(id, owner, {
      status: outcome.status,
      progress: outcome.progress,
      result: outcome.result ?? null,
      error: outcome.status === 'failed' ? outcome.error : null,
      now: finishedAt,
    })
  }

  let dispatched = true
  if (stored && runAfter !== null) {
    dispatched = await dispatchJob(deps, { id, runAfter }, finishedAt).then(
      () => true,
      () => false,
    )
  }
  const status = outcome === 'retry' ? 'queued' : outcome.status
  const record = JSON.stringify({
    event: 'job.run',
    jobId: id,
    kind: job.kind,
    status,
    attempts: job.attempts,
    durationMs: finishedAt - startedAt,
    errorClass,
    leaseLost: stored ? undefined : true,
    dispatched: dispatched ? undefined : false,
  })
  if (status === 'failed' || errorClass) console.error(record)
  else console.info(record)
}

function keepLease(repo: JobsRepo, id: string, owner: string, now: () => number): () => Promise<void> {
  let inFlight: Promise<unknown> = Promise.resolve()
  const timer = setInterval(() => {
    inFlight = inFlight.then(() => {
      const renewedAt = now()
      return repo.renew(id, owner, renewedAt, renewedAt + JOB_LEASE_MS).catch(() => false)
    })
  }, HEARTBEAT_MS)
  return async () => {
    clearInterval(timer)
    await inFlight
  }
}

function isStalled(job: Job, now: number) {
  if (job.status === 'queued') return job.runAfter <= now - STALLED_AFTER_MS
  return job.status === 'running' && (job.leaseExpiresAt ?? 0) < now
}

export async function wakeStalledJob(deps: Pick<JobsDeps, 'jobQueue'>, job: Job, now = Date.now()): Promise<void> {
  if (!isStalled(job, now)) return
  await dispatchJob(deps, { id: job.id, runAfter: now }, now)
}

export async function recoverJobs(deps: JobsDeps, kind: JobKind, now = Date.now()): Promise<number> {
  const stalled = (await deps.jobsRepo.listUnfinished(kind, RECOVERY_LIMIT)).filter((job) => isStalled(job, now))
  for (const job of stalled) await dispatchJob(deps, { id: job.id, runAfter: now }, now)
  return stalled.length
}
