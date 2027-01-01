import { continueTrace, type TraceContext } from '@server/observability/trace'
import {
  BACKGROUND_TASK_FAILURES,
  type BackgroundTask,
  type BackgroundTaskArea,
  type BackgroundTaskRun,
} from '@shared/background-tasks'
import type { Events, Job, Platform } from '../ports'
import { defineEvent } from './events'
import {
  dispatchJob,
  enqueueJob,
  type JobHandler,
  type JobHandlers,
  type JobOutcome,
  recoverJobs,
  runJob,
} from './jobs'

export const FREQUENT_CRON = '*/30 * * * *'
const RECENT_RUNS = 5

type Cadence = 'frequent' | 'maintenance'
type TaskDefinition<Step extends string> = {
  area: BackgroundTaskArea
  canRunManually: boolean
  frequent?: readonly Step[]
  maintenance?: readonly Step[]
  maintenanceRunKey?: string
  manual?: readonly Step[]
}

const tasks = {
  'check-service-health': {
    area: 'system',
    canRunManually: true,
    frequent: ['probe-indexers', 'check-instance-health'],
  },
  'fulfil-requests': {
    area: 'discovery',
    canRunManually: true,
    frequent: ['fulfil-requests'],
  },
  'search-subtitles': {
    area: 'discovery',
    canRunManually: true,
    frequent: ['search-subtitles'],
  },
  'check-subscriptions': {
    area: 'discovery',
    canRunManually: true,
    frequent: ['check-subscriptions'],
    maintenance: ['recover-subscription-checks', 'sync-connectors'],
    maintenanceRunKey: 'check-subscriptions:sync',
    manual: ['recover-subscription-checks', 'sync-connectors', 'check-subscriptions'],
  },
  'deliver-notifications': {
    area: 'system',
    canRunManually: false,
    frequent: ['deliver-notifications', 'recover-event-deliveries'],
  },
  'clean-expired-data': {
    area: 'system',
    canRunManually: false,
    maintenance: [
      'purge-removed-members',
      'purge-expired-release-searches',
      'purge-finished-jobs',
      'purge-expired-leases',
      'purge-inbox',
    ],
  },
  'maintain-download-queue': {
    area: 'system',
    canRunManually: false,
    frequent: ['cancel-paused-downloads', 'reroute-downloads'],
    maintenance: ['recover-download-reconciliations', 'seal-acquisition-credentials', 'seal-share-passcodes'],
    maintenanceRunKey: 'maintain-download-queue:recovery',
  },
  'repair-library-index': {
    area: 'library',
    canRunManually: true,
    frequent: ['backfill-music-artwork'],
    maintenanceRunKey: 'repair-library-index:maintenance',
    maintenance: [
      'backfill-library-files',
      'backfill-music-artwork',
      'refresh-playlist-covers',
      'backfill-audio-runtimes',
      'retry-unidentified-files',
    ],
    manual: [
      'backfill-library-files',
      'backfill-music-artwork',
      'refresh-playlist-covers',
      'backfill-audio-runtimes',
      'recover-storage-scans',
      'retry-unidentified-files',
      'join-moved-songs',
    ],
  },
  'refresh-library-metadata': {
    area: 'library',
    canRunManually: true,
    maintenance: ['refresh-library-metadata'],
  },
  'rebuild-collections': {
    area: 'library',
    canRunManually: true,
    frequent: ['rebuild-collections'],
    maintenance: ['rebuild-collections'],
  },
  'refresh-service-access': {
    area: 'system',
    canRunManually: false,
    maintenance: ['refresh-zpan-sessions', 'refresh-aliyundrive-sessions', 'sync-license'],
  },
} as const satisfies Record<string, TaskDefinition<string>>

const METADATA_STEPS: ReadonlySet<BackgroundTaskStep> = new Set<BackgroundTaskStep>([
  'fulfil-requests',
  'rebuild-collections',
  'check-subscriptions',
  'sync-connectors',
  'backfill-library-files',
  'backfill-music-artwork',
  'refresh-library-metadata',
  'retry-unidentified-files',
  'join-moved-songs',
])

export interface MetadataCooldownGate {
  until(): Promise<number | null>
  note(error: unknown): Promise<boolean>
}

type StepsOf<T> = T extends TaskDefinition<infer Step> ? Step : never
export type BackgroundTaskStep = StepsOf<(typeof tasks)[keyof typeof tasks]>
export type BackgroundTaskMode = Cadence | 'manual'
type TaskAction = (step: BackgroundTaskStep, mode: BackgroundTaskMode, trace: TraceContext) => Promise<unknown>

const definitions = new Map<string, TaskDefinition<BackgroundTaskStep>>(Object.entries(tasks))
const cadences = ['frequent', 'maintenance'] as const
const intervals: Record<Cadence, number> = { frequent: 30, maintenance: 360 }

interface BackgroundTaskPayload {
  taskId: string
  mode: BackgroundTaskMode
}
type BackgroundTaskJob = Job<BackgroundTaskPayload, never, never>
type JobsDeps = Pick<Platform, 'jobsRepo' | 'jobQueue'>

function runKey(taskId: string, task: TaskDefinition<BackgroundTaskStep>, mode: BackgroundTaskMode) {
  return mode === 'maintenance' ? (task.maintenanceRunKey ?? taskId) : taskId
}

export async function listBackgroundTasks(
  deps: Pick<JobsDeps, 'jobsRepo'>,
  now = Date.now(),
): Promise<BackgroundTask[]> {
  const keys = Array.from(definitions, ([id, task]) => [
    id,
    ...(task.maintenanceRunKey ? [task.maintenanceRunKey] : []),
  ])
  const runs = new Map<string, BackgroundTaskRun[]>()
  for (const job of await deps.jobsRepo.listRecentByKeys('background_task', keys.flat(), RECENT_RUNS)) {
    const key = job.dedupeKey ?? ''
    runs.set(key, [...(runs.get(key) ?? []), toRun(job as BackgroundTaskJob)])
  }
  return Array.from(definitions, ([id, task]) => {
    const main = runs.get(id) ?? []
    const extra = task.maintenanceRunKey ? (runs.get(task.maintenanceRunKey) ?? []) : []
    return {
      id,
      area: task.area,
      canRunManually: task.canRunManually,
      schedules: cadences
        .filter((cadence) => task[cadence])
        .map((cadence) => {
          const intervalMinutes = intervals[cadence]
          const period = intervalMinutes * 60_000
          return { intervalMinutes, nextAt: (Math.floor(now / period) + 1) * period }
        }),
      run: currentRun(main[0], extra[0]),
      runs: [...main, ...extra].sort((a, b) => b.queuedAt - a.queuedAt).slice(0, RECENT_RUNS),
    }
  })
}

function currentRun(main: BackgroundTaskRun | undefined, extra: BackgroundTaskRun | undefined) {
  if (!main || !extra) return main ?? extra ?? null
  if (main.status === 'running' && extra.status !== 'running') return main
  if (extra.status === 'running' && main.status !== 'running') return extra
  return main.queuedAt >= extra.queuedAt ? main : extra
}

function toRun(job: BackgroundTaskJob): BackgroundTaskRun {
  const failure = BACKGROUND_TASK_FAILURES.find((value) => value === job.error) ?? 'execution'
  return {
    id: job.id,
    status: job.status === 'queued' && job.startedAt !== null ? 'deferred' : job.status,
    trigger: job.payload.mode === 'manual' ? 'manual' : 'scheduled',
    queuedAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    failure: job.status === 'failed' ? failure : null,
  }
}

export async function getBackgroundTaskRun(
  deps: Pick<JobsDeps, 'jobsRepo'>,
  taskId: string,
  runId: string,
): Promise<BackgroundTaskRun | null> {
  const job = await deps.jobsRepo.get(runId)
  if (job?.kind !== 'background_task' || (job as BackgroundTaskJob).payload.taskId !== taskId) return null
  return toRun(job as BackgroundTaskJob)
}

export type QueuedBackgroundTask = Awaited<ReturnType<typeof queueBackgroundTask>>

export async function queueBackgroundTask(deps: JobsDeps, taskId: string, now = Date.now()) {
  const task = definitions.get(taskId)
  if (!task) return { kind: 'missing' } as const
  if (!task.canRunManually) return { kind: 'automatic' } as const
  const { job, created } = await enqueueJob<BackgroundTaskPayload>(
    deps,
    { kind: 'background_task', dedupeKey: taskId, payload: { taskId, mode: 'manual' } },
    now,
  )
  if (!created) return { kind: 'busy' } as const
  try {
    await dispatchJob(deps, job, now)
  } catch {
    await deps.jobsRepo.failQueued(job.id, 'dispatch', Date.now())
    return { kind: 'unavailable' } as const
  }
  return { kind: 'accepted', run: toRun(job as BackgroundTaskJob) } as const
}

export async function runCronTasks(
  deps: JobsDeps & { idleSteps?: (now: number) => Promise<ReadonlySet<BackgroundTaskStep>> },
  handlers: JobHandlers,
  cadence: Cadence,
  now: () => number = Date.now,
) {
  if (cadence === 'frequent') {
    try {
      await recoverJobs(deps, 'storage_scan', now())
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'storage_scan.recovery_failed',
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }
  }
  let idle: ReadonlySet<BackgroundTaskStep> | undefined
  if (cadence === 'frequent') {
    try {
      idle = await deps.idleSteps?.(now())
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'background_task.due_check_failed',
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }
  }
  const startable = (job: Pick<Job, 'status' | 'runAfter'>) => job.status === 'running' || job.runAfter <= now()
  const unfinished = new Map(
    (await deps.jobsRepo.listUnfinished('background_task', 100))
      .filter(startable)
      .map((job) => [job.dedupeKey, job.id]),
  )
  for (const [taskId, task] of definitions) {
    const jobIds = new Set<string>()
    if (task[cadence]?.some((step) => !idle?.has(step))) {
      const { job } = await enqueueJob<BackgroundTaskPayload>(
        deps,
        { kind: 'background_task', dedupeKey: runKey(taskId, task, cadence), payload: { taskId, mode: cadence } },
        now(),
      )
      if (startable(job)) jobIds.add(job.id)
    }
    for (const key of [taskId, task.maintenanceRunKey]) {
      const jobId = key && unfinished.get(key)
      if (jobId) jobIds.add(jobId)
    }
    for (const jobId of jobIds) await runJob(deps, jobId, handlers, now)
  }
}

export const backgroundTaskFailed = defineEvent<{ taskId: string; runId: string; steps: readonly string[] }>(
  'background-task.failed',
)

export function backgroundTaskHandler(
  execute: TaskAction,
  cooldown: MetadataCooldownGate,
  trace?: TraceContext,
  events?: Pick<Events, 'publish'>,
): JobHandler {
  return async (job) => {
    const { taskId, mode } = (job as BackgroundTaskJob).payload
    const task = definitions.get(taskId)
    const steps = mode === 'manual' ? (task?.manual ?? task?.maintenance ?? task?.frequent) : task?.[mode]
    if (!steps) return { status: 'failed', error: 'execution' }
    const run = await executeTask(execute, cooldown, taskId, job.id, steps, mode, trace ?? continueTrace({}))
    if (mode === 'manual' && run.outcome.status === 'failed' && events) {
      await events.publish(backgroundTaskFailed({ taskId, runId: job.id, steps: run.failedSteps }))
    }
    return run.outcome
  }
}

async function executeTask(
  execute: TaskAction,
  cooldown: MetadataCooldownGate,
  taskId: string,
  runId: string,
  steps: readonly BackgroundTaskStep[],
  mode: BackgroundTaskMode,
  trace: TraceContext,
): Promise<{ outcome: JobOutcome; failedSteps: BackgroundTaskStep[] }> {
  const errors: { step: BackgroundTaskStep; errorClass: string }[] = []
  const skipped: BackgroundTaskStep[] = []
  let busy = steps.some((step) => METADATA_STEPS.has(step)) && (await cooldown.until()) !== null
  for (const step of steps) {
    if (busy && METADATA_STEPS.has(step)) {
      skipped.push(step)
      continue
    }
    try {
      await execute(step, mode, trace)
    } catch (error) {
      if (await cooldown.note(error)) {
        busy = true
        skipped.push(step)
      } else {
        errors.push({ step, errorClass: error instanceof Error ? error.name : 'UnknownError' })
      }
    }
  }
  const failed = errors.length > 0
  const deferred = skipped.length > 0
  const record = JSON.stringify({
    event: 'background_task.completed',
    taskId,
    runId,
    status: deferred ? 'deferred' : failed ? 'failed' : 'succeeded',
    errors: failed ? errors : undefined,
    skipped: deferred ? skipped : undefined,
    traceId: trace.traceId,
    spanId: trace.spanId,
  })
  if (failed) console.error(record)
  else console.info(record)
  const failedSteps = errors.map((error) => error.step)
  if (deferred) return { outcome: { status: 'queued', runAfter: (await cooldown.until()) ?? undefined }, failedSteps }
  return { outcome: failed ? { status: 'failed', error: 'execution' } : { status: 'succeeded' }, failedSteps }
}
