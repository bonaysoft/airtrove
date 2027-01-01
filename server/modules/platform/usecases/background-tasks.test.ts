import { MetadataBusyError } from '@server/kernel/errors'
import { createStorageScan } from '@server/modules/library/usecases/storage-scans'
import { holdMetadataCooldown, metadataCooldownGate } from '@server/modules/metadata'
import { continueTrace } from '@server/observability/trace'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryJobQueue, createMemoryJobsRepo, createMemorySiteSettings } from '../testing'
import {
  type BackgroundTaskStep,
  backgroundTaskHandler,
  getBackgroundTaskRun,
  listBackgroundTasks,
  type MetadataCooldownGate,
  queueBackgroundTask,
  runCronTasks,
} from './background-tasks'
import { JOB_LEASE_MS, type JobHandlers, runJob } from './jobs'

const idle: MetadataCooldownGate = { until: async () => null, note: async () => false }

function fixture(cooldown: MetadataCooldownGate = idle) {
  const deps = { jobsRepo: createMemoryJobsRepo(), jobQueue: createMemoryJobQueue() }
  const execute = vi.fn(async (_step: string, _mode: string, _trace: unknown): Promise<unknown> => undefined)
  const events = { publish: vi.fn(async (_event: unknown) => undefined) }
  const handlers = { background_task: backgroundTaskHandler(execute, cooldown, undefined, events) } as JobHandlers
  const task = async (id: string, now?: number) => (await listBackgroundTasks(deps, now)).find((item) => item.id === id)
  const steps = () => execute.mock.calls.map(([step]) => step)
  return { deps, execute, handlers, task, steps, events }
}

async function scanHeldUntil(
  deps: { jobsRepo: ReturnType<typeof createMemoryJobsRepo>; jobQueue: ReturnType<typeof createMemoryJobQueue> },
  leaseExpiresAt: number,
) {
  const scan = await createStorageScan(
    {
      ...deps,
      storagesRepo: { getEnabled: async () => ({ id: 'storage-1' }) },
    } as unknown as Parameters<typeof createStorageScan>[0],
    { storageId: 'storage-1', requestedByUserId: 'admin' },
    0,
  )
  await deps.jobsRepo.claim(scan.id, 'stopped-worker', leaseExpiresAt - JOB_LEASE_MS, leaseExpiresAt)
  deps.jobQueue.sent.length = 0
  return scan
}

it('lists both schedules for a shared task with its latest runs', async () => {
  const { deps, handlers, task } = fixture()
  const now = Date.UTC(2026, 11, 4, 7, 10)
  expect(await listBackgroundTasks(deps, now)).toHaveLength(11)
  expect(await task('rebuild-collections', now)).toEqual({
    id: 'rebuild-collections',
    area: 'library',
    canRunManually: true,
    schedules: [
      { intervalMinutes: 30, nextAt: Date.UTC(2026, 11, 4, 7, 30) },
      { intervalMinutes: 360, nextAt: Date.UTC(2026, 11, 4, 12) },
    ],
    run: null,
    runs: [],
  })

  let clock = now
  for (let pass = 0; pass < 7; pass += 1) {
    clock += 30 * 60_000
    await runCronTasks(deps, handlers, 'frequent', () => clock)
  }
  const listed = await task('rebuild-collections', clock)
  expect(listed?.runs).toHaveLength(5)
  expect(listed?.runs.map((run) => run.queuedAt)).toEqual([0, 1, 2, 3, 4].map((ago) => clock - ago * 30 * 60_000))
  expect(listed?.run).toEqual(listed?.runs[0])
  expect(listed?.run).toMatchObject({ status: 'succeeded', trigger: 'scheduled', failure: null, finishedAt: clock })
})

it('queues known tasks once and records a dispatch failure', async () => {
  const { deps, task } = fixture()
  const send = vi.spyOn(deps.jobQueue, 'send')
  expect(await queueBackgroundTask(deps, 'missing')).toEqual({ kind: 'missing' })
  expect(await queueBackgroundTask(deps, 'clean-expired-data')).toEqual({ kind: 'automatic' })
  expect(deps.jobsRepo.rows.size).toBe(0)

  const accepted = await queueBackgroundTask(deps, 'check-service-health')
  expect(accepted).toMatchObject({ kind: 'accepted', run: { status: 'queued', trigger: 'manual', failure: null } })
  expect(send).toHaveBeenCalledExactlyOnceWith(accepted.kind === 'accepted' ? accepted.run.id : '', undefined)
  expect(await queueBackgroundTask(deps, 'check-service-health')).toEqual({ kind: 'busy' })
  expect(send).toHaveBeenCalledOnce()

  send.mockRejectedValueOnce(new Error('unavailable'))
  expect(await queueBackgroundTask(deps, 'search-subtitles')).toEqual({ kind: 'unavailable' })
  expect((await task('search-subtitles'))?.run).toMatchObject({ status: 'failed', failure: 'dispatch' })
  expect(await queueBackgroundTask(deps, 'search-subtitles')).toMatchObject({ kind: 'accepted' })
})

it('reads a run only through the task it ran', async () => {
  const { deps, handlers } = fixture()
  const now = Date.UTC(2026, 11, 4, 7, 10)
  const accepted = await queueBackgroundTask(deps, 'check-service-health', now)
  const runId = accepted.kind === 'accepted' ? accepted.run.id : ''
  expect(await getBackgroundTaskRun(deps, 'check-service-health', runId)).toEqual({
    id: runId,
    status: 'queued',
    trigger: 'manual',
    queuedAt: now,
    startedAt: null,
    finishedAt: null,
    failure: null,
  })
  await runJob(deps, runId, handlers, () => now + 1)
  expect(await getBackgroundTaskRun(deps, 'check-service-health', runId)).toMatchObject({
    status: 'succeeded',
    finishedAt: now + 1,
  })
  expect(await getBackgroundTaskRun(deps, 'search-subtitles', runId)).toBeNull()
  expect(await getBackgroundTaskRun(deps, 'check-service-health', 'missing')).toBeNull()

  const run = await deps.jobsRepo.get(runId)
  if (run) await deps.jobsRepo.insert({ ...run, id: 'other-kind', kind: 'license_sync' })
  expect(await getBackgroundTaskRun(deps, 'check-service-health', 'other-kind')).toBeNull()
})

it('runs a queued run once, however often its message is delivered', async () => {
  const { deps, execute, handlers, task } = fixture()
  const trace = continueTrace({})
  const traced = { background_task: backgroundTaskHandler(execute, idle, trace) } as JobHandlers
  const accepted = await queueBackgroundTask(deps, 'check-service-health')
  if (accepted.kind !== 'accepted') throw new Error('The run was not accepted.')

  await runJob(deps, accepted.run.id, traced)
  await runJob(deps, accepted.run.id, traced)
  await runJob(deps, 'missing', handlers)

  expect(execute.mock.calls).toEqual([
    ['probe-indexers', 'manual', trace],
    ['check-instance-health', 'manual', trace],
  ])
  expect((await task('check-service-health'))?.run).toMatchObject({
    id: accepted.run.id,
    status: 'succeeded',
    trigger: 'manual',
    failure: null,
  })
})

it('continues sibling steps and later tasks after a scheduled failure', async () => {
  const { deps, execute, handlers, task } = fixture()
  execute.mockRejectedValueOnce(new TypeError('upstream failed'))
  await runCronTasks(deps, handlers, 'frequent')
  expect(execute).toHaveBeenCalledTimes(11)
  expect(execute).toHaveBeenCalledWith('backfill-music-artwork', 'frequent', expect.any(Object))
  expect(execute).toHaveBeenNthCalledWith(1, 'probe-indexers', 'frequent', expect.any(Object))
  expect(execute).toHaveBeenNthCalledWith(2, 'check-instance-health', 'frequent', expect.any(Object))
  expect((await task('check-service-health'))?.run).toMatchObject({
    status: 'failed',
    trigger: 'scheduled',
    failure: 'execution',
  })
})

it('tells the administrators when a run one of them started fails, and not when a scheduled one does [spec: notifications/background-task-failed]', async () => {
  const { deps, execute, handlers, events } = fixture()
  execute.mockRejectedValueOnce(new TypeError('upstream failed'))
  await runCronTasks(deps, handlers, 'frequent')
  expect(events.publish).not.toHaveBeenCalled()

  execute.mockRejectedValueOnce(new TypeError('upstream failed'))
  const accepted = await queueBackgroundTask(deps, 'check-service-health')
  if (accepted.kind !== 'accepted') throw new Error('The run was not accepted.')
  await runJob(deps, accepted.run.id, handlers)
  expect(events.publish.mock.calls).toEqual([
    [
      expect.objectContaining({
        payload: { taskId: 'check-service-health', runId: accepted.run.id, steps: ['probe-indexers'] },
      }),
    ],
  ])
})

it('runs one repair job for the library, including unfinished scans', async () => {
  const { deps, handlers, steps, task } = fixture()
  const accepted = await queueBackgroundTask(deps, 'repair-library-index')
  if (accepted.kind !== 'accepted') throw new Error('The run was not accepted.')
  await runJob(deps, accepted.run.id, handlers)
  expect(steps()).toEqual([
    'backfill-library-files',
    'backfill-music-artwork',
    'refresh-playlist-covers',
    'backfill-audio-runtimes',
    'recover-storage-scans',
    'retry-unidentified-files',
    'join-moved-songs',
  ])
  expect((await task('repair-library-index'))?.runs).toEqual([
    expect.objectContaining({ id: accepted.run.id, status: 'succeeded', failure: null }),
  ])
})

it('joins songs a scan left without their files only when an administrator runs the library repair [spec: library/join-moved-songs]', async () => {
  const { deps, execute, handlers } = fixture()
  await runCronTasks(deps, handlers, 'maintenance')
  await runCronTasks(deps, handlers, 'frequent')
  expect(execute).toHaveBeenCalledWith('backfill-audio-runtimes', 'maintenance', expect.any(Object))
  expect(execute).not.toHaveBeenCalledWith('join-moved-songs', expect.any(String), expect.any(Object))
})

it('runs the recovery pass for the download queue on the maintenance schedule', async () => {
  const { deps, execute, handlers } = fixture()
  await runCronTasks(deps, handlers, 'maintenance')
  expect(execute).toHaveBeenCalledWith('recover-download-reconciliations', 'maintenance', expect.any(Object))
  expect(execute).not.toHaveBeenCalledWith('cancel-paused-downloads', expect.any(String), expect.any(Object))
  expect(
    [...deps.jobsRepo.rows.values()].find((job) => job.dedupeKey === 'maintain-download-queue:recovery'),
  ).toMatchObject({ status: 'succeeded', payload: { taskId: 'maintain-download-queue', mode: 'maintenance' } })
})

it('seals the extraction codes of stored share transfers on the maintenance schedule', async () => {
  const { deps, execute, handlers } = fixture()
  await runCronTasks(deps, handlers, 'maintenance')
  expect(execute).toHaveBeenCalledWith('seal-share-passcodes', 'maintenance', expect.any(Object))
})

it('removes expired leases and old finished jobs with the other expired data', async () => {
  const { deps, handlers, steps } = fixture()
  await runCronTasks(deps, handlers, 'maintenance')
  expect(steps()).toEqual(expect.arrayContaining(['purge-finished-jobs', 'purge-expired-leases']))
})

it('shows download maintenance as running whenever either pass is still active', async () => {
  const now = Date.UTC(2026, 11, 4, 12)
  const task = 'maintain-download-queue'
  for (const stillRunning of [task, `${task}:recovery`]) {
    const { deps, handlers } = fixture()
    await runCronTasks(deps, handlers, 'frequent', () => now)
    await runCronTasks(deps, handlers, 'maintenance', () => now + 100)
    const listed = async () => (await listBackgroundTasks(deps, now + 200)).find(({ id }) => id === task)
    expect((await listed())?.run).toMatchObject({ status: 'succeeded', queuedAt: now + 100 })
    expect((await listed())?.runs.map((run) => run.queuedAt)).toEqual([now + 100, now])

    const pass = [...deps.jobsRepo.rows.values()].find((job) => job.dedupeKey === stillRunning)
    if (!pass) throw new Error('The pass did not run.')
    deps.jobsRepo.rows.set(pass.id, { ...pass, status: 'running', finishedAt: null })
    expect((await listed())?.run).toMatchObject({ id: pass.id, status: 'running' })
  }
})

it('leaves a task whose run still holds its lease, and takes the run over once the lease expired', async () => {
  const { deps, execute, handlers, task } = fixture()
  const started = Date.UTC(2026, 11, 4, 12)
  let resume!: () => void
  execute.mockImplementationOnce(() => new Promise<void>((resolve) => (resume = resolve)))
  const stalled = runCronTasks(deps, handlers, 'frequent', () => started)
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
  const interrupted = (await task('check-service-health', started))?.run
  expect(interrupted).toMatchObject({ status: 'running' })

  execute.mockClear()
  await runCronTasks(deps, handlers, 'frequent', () => started + JOB_LEASE_MS)
  expect(execute).not.toHaveBeenCalledWith('probe-indexers', expect.anything(), expect.anything())
  expect((await task('check-service-health', started))?.run).toMatchObject({ id: interrupted?.id, status: 'running' })

  await runCronTasks(deps, handlers, 'frequent', () => started + JOB_LEASE_MS + 1)
  expect(execute).toHaveBeenCalledWith('probe-indexers', 'frequent', expect.any(Object))
  const takenOver = {
    id: interrupted?.id,
    status: 'succeeded',
    startedAt: started,
    finishedAt: started + JOB_LEASE_MS + 1,
  }
  expect((await task('check-service-health'))?.runs).toEqual([expect.objectContaining(takenOver)])

  resume()
  await stalled
  expect((await task('check-service-health'))?.runs).toEqual([expect.objectContaining(takenOver)])
})

const METADATA_STEPS = [
  'fulfil-requests',
  'rebuild-collections',
  'check-subscriptions',
  'sync-connectors',
  'backfill-library-files',
  'backfill-music-artwork',
  'refresh-library-metadata',
  'retry-unidentified-files',
]

describe('background work while AirMeta is busy [spec: metadata/busy-pauses-background-work]', () => {
  it('skips every step that reads AirMeta until the cooldown ends, then runs them again', async () => {
    const settings = { siteSettings: createMemorySiteSettings() }
    let now = Date.UTC(2026, 11, 5, 8)
    const { deps, execute, handlers, task } = fixture(metadataCooldownGate(settings, () => now))
    const airMetaReads: string[] = []
    execute.mockImplementation(async (step: string) => {
      if (METADATA_STEPS.includes(step)) airMetaReads.push(step)
    })

    await holdMetadataCooldown(settings, 60, now)
    for (const cadence of ['frequent', 'maintenance'] as const) await runCronTasks(deps, handlers, cadence, () => now)
    expect(airMetaReads).toEqual([])
    expect(execute).toHaveBeenCalledWith('probe-indexers', 'frequent', expect.any(Object))
    expect(execute).toHaveBeenCalledWith('purge-expired-leases', 'maintenance', expect.any(Object))
    for (const taskId of ['refresh-library-metadata', 'check-subscriptions']) {
      expect((await task(taskId, now))?.run).toMatchObject({ status: 'deferred', failure: null, finishedAt: null })
      expect(await queueBackgroundTask(deps, taskId, now)).toEqual({ kind: 'busy' })
    }
    expect(deps.jobQueue.sent).toContainEqual({
      jobId: (await task('refresh-library-metadata', now))?.run?.id,
      delaySeconds: 60,
    })

    now += 30_000
    await runCronTasks(deps, handlers, 'frequent', () => now)
    expect(airMetaReads).toEqual([])

    now += 30_000
    await runCronTasks(deps, handlers, 'frequent', () => now)
    expect(new Set(airMetaReads)).toEqual(new Set(METADATA_STEPS))
    expect((await task('refresh-library-metadata', now))?.run).toMatchObject({ status: 'succeeded' })
  })

  it('revisits a deferred maintenance task on the next frequent pass', async () => {
    let busy = true
    const { deps, execute, handlers } = fixture({
      until: async () => (busy ? Date.now() + 60_000 : null),
      note: async () => false,
    })
    await runCronTasks(deps, handlers, 'maintenance')
    expect(execute).not.toHaveBeenCalledWith('refresh-library-metadata', 'maintenance', expect.any(Object))

    busy = false
    execute.mockClear()
    await runCronTasks(deps, handlers, 'frequent', () => Date.now() + 60_000)
    expect(execute).toHaveBeenCalledWith('refresh-library-metadata', 'maintenance', expect.any(Object))
    expect(execute).not.toHaveBeenCalledWith('refresh-zpan-sessions', 'maintenance', expect.any(Object))
  })

  it('stops reading AirMeta for the rest of a run once a step is told it is busy', async () => {
    const settings = { siteSettings: createMemorySiteSettings() }
    const now = Date.UTC(2026, 11, 5, 8)
    const gate = metadataCooldownGate(settings, () => now)
    const { deps, execute, handlers, steps, task } = fixture(gate)
    execute.mockImplementation(async (step: string) => {
      if (step === 'backfill-library-files') throw new MetadataBusyError(120)
    })
    const accepted = await queueBackgroundTask(deps, 'repair-library-index', now)
    if (accepted.kind !== 'accepted') throw new Error('The run was not accepted.')
    await runJob(deps, accepted.run.id, handlers, () => now)
    expect(steps()).toEqual([
      'backfill-library-files',
      'refresh-playlist-covers',
      'backfill-audio-runtimes',
      'recover-storage-scans',
    ])
    expect(await gate.until()).toBe(now + 120_000)
    expect((await task('repair-library-index', now))?.run).toMatchObject({ status: 'deferred', failure: null })
    expect(deps.jobsRepo.rows.get(accepted.run.id)).toMatchObject({ status: 'queued', runAfter: now + 120_000 })
  })
})

describe('storage scans whose worker stopped', () => {
  it('wakes a scan whose lease ended 1 ms ago on a frequent pass [spec: background-tasks/stopped-scan-resumed]', async () => {
    const { deps, handlers } = fixture()
    const now = 10 * JOB_LEASE_MS
    const scan = await scanHeldUntil(deps, now - 1)
    await runCronTasks(deps, handlers, 'frequent', () => now)
    expect(deps.jobQueue.sent).toEqual([{ jobId: scan.id, delaySeconds: undefined }])
  })

  it('leaves a scan whose lease ends now or later alone on a frequent pass [spec: background-tasks/stopped-scan-resumed]', async () => {
    const now = 10 * JOB_LEASE_MS
    for (const leaseExpiresAt of [now, now + 60_000]) {
      const { deps, handlers } = fixture()
      const scan = await scanHeldUntil(deps, leaseExpiresAt)
      const before = deps.jobsRepo.rows.get(scan.id)
      await runCronTasks(deps, handlers, 'frequent', () => now)
      expect(deps.jobQueue.sent.some((message) => message.jobId === scan.id)).toBe(false)
      expect(deps.jobsRepo.rows.get(scan.id)).toEqual(before)
    }
  })

  it('wakes a scan whose lease ended while AirMeta is cooling down [spec: background-tasks/stopped-scan-resumed]', async () => {
    const now = 10 * JOB_LEASE_MS
    const cooldown: MetadataCooldownGate = { until: async () => now + 60_000, note: async () => false }
    const { deps, handlers } = fixture(cooldown)
    const scan = await scanHeldUntil(deps, now - 1)
    await runCronTasks(deps, handlers, 'frequent', () => now)
    expect(deps.jobQueue.sent.filter((message) => message.jobId === scan.id)).toHaveLength(1)
  })

  it('goes on with the frequent pass when waking a scan fails, and logs it [spec: background-tasks/stopped-scan-resumed]', async () => {
    const now = 10 * JOB_LEASE_MS
    const { deps, execute, handlers } = fixture()
    const scan = await scanHeldUntil(deps, now - 1)
    vi.spyOn(deps.jobQueue, 'send').mockRejectedValue(new Error('queue unavailable'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runCronTasks(deps, handlers, 'frequent', () => now)
    expect(execute).toHaveBeenCalledTimes(11)
    expect(deps.jobsRepo.rows.get(scan.id)).toMatchObject({ status: 'running', error: null })
    const records = error.mock.calls.map(
      ([line]) => JSON.parse(String(line)) as { event?: string; errorClass?: string },
    )
    expect(records.filter((record) => record.event === 'storage_scan.recovery_failed')).toEqual([
      { event: 'storage_scan.recovery_failed', errorClass: 'JobDispatchError' },
    ])
  })

  it('does not run the storage scan recovery step on a maintenance pass [spec: background-tasks/stopped-scan-resumed]', async () => {
    const now = 10 * JOB_LEASE_MS
    const { deps, execute, handlers } = fixture()
    const scan = await scanHeldUntil(deps, now - 1)
    await runCronTasks(deps, handlers, 'maintenance', () => now)
    expect(execute).not.toHaveBeenCalledWith('recover-storage-scans', expect.anything(), expect.anything())
    expect(deps.jobQueue.sent.some((message) => message.jobId === scan.id)).toBe(false)
  })
})

it('skips idle frequent runs but keeps both health checks [spec: background-tasks/skip-idle]', async () => {
  const { deps, handlers, steps, task } = fixture()
  const idleSteps = async () =>
    new Set<BackgroundTaskStep>([
      'fulfil-requests',
      'search-subtitles',
      'check-subscriptions',
      'deliver-notifications',
      'recover-event-deliveries',
      'cancel-paused-downloads',
      'reroute-downloads',
      'backfill-music-artwork',
      'rebuild-collections',
    ])
  await runCronTasks({ ...deps, idleSteps }, handlers, 'frequent')
  expect(steps()).toEqual(['probe-indexers', 'check-instance-health'])
  expect((await task('search-subtitles'))?.runs).toEqual([])
})

it('runs a due sibling and recovers a manual run even when its step is idle [spec: background-tasks/due-work]', async () => {
  const { deps, handlers, steps, task } = fixture()
  const idleSteps = async () => new Set<BackgroundTaskStep>(['search-subtitles', 'deliver-notifications'])
  expect((await queueBackgroundTask(deps, 'search-subtitles')).kind).toBe('accepted')
  await runCronTasks({ ...deps, idleSteps }, handlers, 'frequent')
  expect(steps()).toContain('recover-event-deliveries')
  expect(steps()).toContain('deliver-notifications')
  expect((await task('search-subtitles'))?.runs).toEqual([
    expect.objectContaining({ trigger: 'manual', status: 'succeeded' }),
  ])
})

it('runs the complete frequent pass when due checks fail', async () => {
  const { deps, handlers, steps } = fixture()
  await runCronTasks({ ...deps, idleSteps: vi.fn().mockRejectedValue(new Error('unavailable')) }, handlers, 'frequent')
  expect(steps()).toHaveLength(11)
})
