import type { RawEnv } from '@server/env'
import worker, { DownloaderHub, DriveRelay, LiveHub } from '@server/worker'
import { claimQueuedMessage, tagQueuedMessage, trackQueueDelivery } from './background-guard-state'

export { DownloaderHub, DriveRelay, LiveHub }

interface QueueProducer {
  send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown>
  sendBatch?(messages: Iterable<{ body: unknown; options?: { delaySeconds?: number } }>): Promise<unknown>
}

function guardedEnvFor(env: RawEnv, generation: number): RawEnv {
  const base = (env as unknown as { JOBS: QueueProducer }).JOBS
  const jobs = {
    async send(message: unknown, options?: { delaySeconds?: number }) {
      return base.send(tagQueuedMessage(message, generation), options)
    },
    async sendBatch(messages: Iterable<{ body: unknown; options?: { delaySeconds?: number } }>) {
      const tagged = [...messages].map((item) => ({
        ...item,
        body: tagQueuedMessage(item.body, generation),
      }))
      if (!base.sendBatch) {
        for (const item of tagged) await base.send(item.body, item.options)
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }
      }
      return base.sendBatch(tagged)
    },
  }
  return { ...env, JOBS: jobs } as unknown as RawEnv
}

async function deliver(message: Message<unknown>, env: RawEnv, ctx: ExecutionContext | undefined, generation: number) {
  const guarded = guardedEnvFor(env, generation)
  await worker.queue(
    {
      messages: [message],
      retryAll() {},
    } as unknown as Parameters<typeof worker.queue>[0],
    guarded,
    ctx,
  )
}

export default {
  fetch: worker.fetch,
  scheduled: worker.scheduled,
  async queue(batch: MessageBatch<unknown>, env: RawEnv, ctx?: ExecutionContext): Promise<void> {
    const deliveries: Promise<void>[] = []
    for (const message of batch.messages) {
      const generation = claimQueuedMessage(message.body)
      if (generation === null) {
        message.ack()
        continue
      }
      const delivery = deliver(message, env, ctx, generation)
      trackQueueDelivery(
        generation,
        delivery.then(
          () => undefined,
          () => undefined,
        ),
      )
      deliveries.push(delivery)
    }
    await Promise.allSettled(deliveries)
  },
}
