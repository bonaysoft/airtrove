import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Job } from '../ports'
import { createMemoryJobQueue, createMemoryJobsRepo } from '../testing'
import {
  createEvents,
  type DeliveryCooldown,
  defineEvent,
  type EventDelivery,
  eventDeliveryHandler,
  on,
} from './events'
import { JOB_MAX_ATTEMPTS, runJob } from './jobs'

const NOW = 1_800_000_000_000
const itemSaved = defineEvent<{ itemId: string; userId: string }>('item.saved')
const itemDropped = defineEvent<{ itemId: string }>('item.dropped')

function fixture() {
  const deps = { jobsRepo: createMemoryJobsRepo(), jobQueue: createMemoryJobQueue() }
  const calls: string[] = []
  return { deps, calls }
}

const deliveries = (rows: Map<string, Job>) => [...rows.values()].filter((job) => job.kind === 'event_delivery')

afterEach(() => vi.restoreAllMocks())

describe('events', () => {
  it('declares an event by its name, and makes one from a payload of ids', () => {
    expect(itemSaved.name).toBe('item.saved')
    expect(itemSaved({ itemId: 'i1', userId: 'u1' })).toEqual({
      name: 'item.saved',
      payload: { itemId: 'i1', userId: 'u1' },
    })
  })

  it('runs only the event’s subscribers, in the order they are listed', async () => {
    const { deps, calls } = fixture()
    const subscribers = [
      on(itemSaved, 'second-listed-first', async ({ itemId }) => void calls.push(`a:${itemId}`)),
      on(itemDropped, 'other-event', async () => void calls.push('other')),
      on(itemSaved, 'then-this', async ({ userId }) => void calls.push(`b:${userId}`)),
    ]
    await createEvents(deps, () => subscribers).publish(itemSaved({ itemId: 'i1', userId: 'u1' }))
    expect(calls).toEqual(['a:i1', 'b:u1'])
    expect(deliveries(deps.jobsRepo.rows)).toEqual([])
  })

  it('keeps a failing subscriber as a job, runs the next one, and does not fail the publisher [spec: background-tasks/follow-up-work-retried]', async () => {
    const { deps, calls } = fixture()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let failures = 2
    const subscribers = [
      on(itemSaved, 'flaky', async ({ itemId }) => {
        calls.push(`flaky:${itemId}`)
        if (failures-- > 0) throw new TypeError('not yet')
      }),
      on(itemSaved, 'steady', async ({ itemId }) => void calls.push(`steady:${itemId}`)),
    ]
    const event = itemSaved({ itemId: 'i1', userId: 'u1' })

    await expect(
      createEvents(
        deps,
        () => subscribers,
        () => NOW,
      ).publish(event),
    ).resolves.toBeUndefined()
    expect(calls).toEqual(['flaky:i1', 'steady:i1'])
    const [job] = deliveries(deps.jobsRepo.rows)
    expect(job).toMatchObject({ status: 'queued', runAfter: NOW, payload: { event, subscriber: 'flaky' } })
    expect(deps.jobQueue.sent).toEqual([{ jobId: job?.id, delaySeconds: undefined }])
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      event: 'event.subscriber.failed',
      eventName: 'item.saved',
      subscriber: 'flaky',
      errorClass: 'TypeError',
      jobId: job?.id,
    })

    const handlers = { event_delivery: eventDeliveryHandler(subscribers) } as never
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    await runJob(deps, String(job?.id), handlers, () => NOW)
    expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ status: 'queued', runAfter: NOW + 60_000 })
    await runJob(deps, String(job?.id), handlers, () => NOW + 60_000)
    expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ status: 'succeeded' })
    expect(calls).toEqual(['flaky:i1', 'steady:i1', 'flaky:i1', 'flaky:i1'])
  })

  it('gives up on a subscriber that keeps failing once the job runner does', async () => {
    const { deps } = fixture()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const subscribers = [
      on(itemSaved, 'broken', async () => {
        throw new Error('always')
      }),
    ]
    await createEvents(
      deps,
      () => subscribers,
      () => NOW,
    ).publish(itemSaved({ itemId: 'i1', userId: 'u1' }))
    const [job] = deliveries(deps.jobsRepo.rows)
    const handlers = { event_delivery: eventDeliveryHandler(subscribers) } as never
    for (let attempt = 0; attempt < JOB_MAX_ATTEMPTS; attempt++) {
      await runJob(deps, String(job?.id), handlers, () => NOW + attempt * 60_000)
    }
    expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ status: 'failed', error: 'always' })
  })

  it('puts off a subscriber that met AirMeta busy until its cooldown ends, without using up an attempt', async () => {
    const { deps, calls } = fixture()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    let cooling: number | null = null
    let clock = NOW
    const cooldown: DeliveryCooldown = {
      until: async () => (cooling !== null && cooling > clock ? cooling : null),
      note: async (error) => {
        if (!(error instanceof MetadataBusyError)) return false
        cooling = clock + error.retryAfterSeconds * 1000
        return true
      },
    }
    let busy = JOB_MAX_ATTEMPTS + 1
    const subscribers = [
      on(
        itemSaved,
        'files',
        async ({ itemId }) => {
          calls.push(`files:${itemId}`)
          if (busy-- > 0) throw new MetadataBusyError(120)
        },
        { readsMetadata: true },
      ),
      on(itemSaved, 'tells', async ({ itemId }) => void calls.push(`tells:${itemId}`)),
    ]
    const events = createEvents(
      deps,
      () => subscribers,
      () => clock,
      cooldown,
    )
    await events.publish(itemSaved({ itemId: 'i1', userId: 'u1' }))
    const [job] = deliveries(deps.jobsRepo.rows)
    expect(job).toMatchObject({ status: 'queued', runAfter: NOW + 120_000, attempts: 0 })
    expect(deps.jobQueue.sent).toEqual([{ jobId: job?.id, delaySeconds: 120 }])

    await events.publish(itemSaved({ itemId: 'i2', userId: 'u1' }))
    expect(calls).toEqual(['files:i1', 'tells:i1', 'tells:i2'])
    expect(deliveries(deps.jobsRepo.rows).map((row) => row.runAfter)).toEqual([NOW + 120_000, NOW + 120_000])

    const handlers = { event_delivery: eventDeliveryHandler(subscribers, cooldown, () => clock) } as never
    for (let run = 1; run <= JOB_MAX_ATTEMPTS; run++) {
      clock = NOW + run * 120_000
      await runJob(deps, String(job?.id), handlers, () => clock)
      expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ status: 'queued', runAfter: clock + 120_000 })
    }
    clock += 120_000
    await runJob(deps, String(job?.id), handlers, () => clock)
    expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ status: 'succeeded' })
  })

  it('reschedules only the pending track delivery and reports exhaustion', async () => {
    const { deps } = fixture()
    let now = NOW
    const exhausted = vi.fn(async () => undefined)
    const handle = vi.fn(async ({ itemId }: { itemId: string }) => {
      if (itemId === 'pending') throw new MetadataPendingError(13)
    })
    const subscribers = [
      on(itemSaved, 'file', handle, {
        readsMetadata: true,
        retry: { key: ({ itemId }) => itemId, maxReschedules: 2, exhausted },
      }),
    ]
    const cooldown = { until: async () => null, note: vi.fn(async () => true) }
    const events = createEvents(
      deps,
      () => subscribers,
      () => now,
      cooldown,
    )
    const pending = itemSaved({ itemId: 'pending', userId: 'u1' })
    await events.publish(pending)
    await events.publish(pending)
    await events.publish(itemSaved({ itemId: 'other', userId: 'u1' }))
    const [job] = deliveries(deps.jobsRepo.rows)
    expect(deliveries(deps.jobsRepo.rows)).toHaveLength(1)
    expect(job).toMatchObject({ runAfter: now + 13_000, progress: 1 })
    expect(deps.jobQueue.sent).toEqual([{ jobId: job?.id, delaySeconds: 13 }])
    expect(handle).toHaveBeenLastCalledWith({ itemId: 'other', userId: 'u1' })
    const handlers = { event_delivery: eventDeliveryHandler(subscribers, cooldown, () => now) } as never
    now += 13_000
    await runJob(deps, String(job?.id), handlers, () => now)
    expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ runAfter: now + 13_000, progress: 2 })
    now += 13_000
    await runJob(deps, String(job?.id), handlers, () => now)
    expect(deps.jobsRepo.rows.get(String(job?.id))).toMatchObject({ status: 'failed' })
    expect(exhausted).toHaveBeenCalledExactlyOnceWith(pending.payload)
    expect(cooldown.note).not.toHaveBeenCalled()
  })

  it('runs a retried delivery that reads AirMeta only once its cooldown ends', async () => {
    const { calls } = fixture()
    const subscribers = [
      on(itemSaved, 'files', async ({ itemId }) => void calls.push(`files:${itemId}`), { readsMetadata: true }),
    ]
    const cooldown: DeliveryCooldown = { until: async () => NOW + 30_000, note: async () => false }
    const delivery: EventDelivery = { event: itemSaved({ itemId: 'i1', userId: 'u1' }), subscriber: 'files' }
    const handle = eventDeliveryHandler(subscribers, cooldown, () => NOW)
    expect(await handle({ payload: delivery } as Job)).toEqual({ status: 'queued', runAfter: NOW + 30_000 })
    expect(calls).toEqual([])
    const broken = [
      on(itemSaved, 'files', async () => {
        throw new TypeError('down')
      }),
    ]
    await expect(eventDeliveryHandler(broken, cooldown)({ payload: delivery } as Job)).rejects.toThrow('down')
  })

  it('fails a retried delivery whose subscriber is no longer listed', async () => {
    const delivery: EventDelivery = { event: itemSaved({ itemId: 'i1', userId: 'u1' }), subscriber: 'gone' }
    const handler = eventDeliveryHandler([on(itemDropped, 'gone', async () => undefined)])
    expect(await handler({ payload: delivery } as Job)).toEqual({
      status: 'failed',
      error: 'gone no longer subscribes to item.saved.',
    })
  })

  it('still answers the publisher when a failure cannot be kept or its queue message sent', async () => {
    const { deps, calls } = fixture()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const subscribers = [
      on(itemSaved, 'flaky', async () => {
        throw new Error('down')
      }),
      on(itemSaved, 'steady', async () => void calls.push('steady')),
    ]
    deps.jobQueue.send = async () => {
      throw new Error('queue down')
    }
    await createEvents(
      deps,
      () => subscribers,
      () => NOW,
    ).publish(itemSaved({ itemId: 'i1', userId: 'u1' }))
    expect(deliveries(deps.jobsRepo.rows)).toHaveLength(1)

    deps.jobsRepo.insert = async () => {
      throw new Error('d1 down')
    }
    await createEvents(deps, () => subscribers).publish(itemSaved({ itemId: 'i2', userId: 'u1' }))
    expect(calls).toEqual(['steady', 'steady'])
    expect(JSON.parse(String(error.mock.calls.at(-1)?.[0]))).toMatchObject({
      subscriber: 'flaky',
      kept: false,
      storeError: 'Error: d1 down',
    })
  })
})
