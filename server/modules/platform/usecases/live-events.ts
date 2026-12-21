import type { LiveEvent } from '@shared/types/platform'
import type { Job, JobsRepo, LiveAudience, LiveCloseTarget, LiveEventsGateway } from '../ports'

export const NO_LISTENER_PAUSE_MS = 30_000

let quietUntil = 0

export function resetLiveListeners() {
  quietUntil = 0
}

export function membersListening(now: number): boolean {
  return now >= quietUntil
}

export async function publishLive(live: LiveEventsGateway, event: LiveEvent, audience: LiveAudience, now: number) {
  try {
    const { listeners } = await live.publish(event, audience)
    if (audience === 'members') quietUntil = listeners === 0 ? now + NO_LISTENER_PAUSE_MS : 0
  } catch (error) {
    console.warn(JSON.stringify({ event: 'live.publish.failed', type: event.type, error: String(error) }))
  }
}

export async function closeLive(live: LiveEventsGateway | undefined, target: LiveCloseTarget): Promise<void> {
  if (!live?.close) return
  try {
    await live.close(target)
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'live.close.failed',
        target: 'sessionId' in target ? 'session' : 'member',
        error: String(error),
      }),
    )
  }
}

export function announcing<R extends object, K extends keyof R>(
  repo: R,
  methods: readonly K[],
  announce: (method: K, args: unknown[], result: unknown) => Promise<void>,
): R {
  const wrapped = { ...repo }
  for (const method of methods) {
    const original = repo[method] as (...args: unknown[]) => Promise<unknown>
    wrapped[method] = (async (...args: unknown[]) => {
      const result = await original.apply(repo, args)
      await announce(method, args, result)
      return result
    }) as R[K]
  }
  return wrapped
}

export function withLiveJobs(repo: JobsRepo, live: LiveEventsGateway | undefined): JobsRepo {
  if (!live) return repo
  return announcing(
    repo,
    ['insert', 'claim', 'requeue', 'finish', 'replaceActivePayload', 'reportProgress'] as const,
    async (method, args, result) => {
      const job = (method === 'insert' ? result && args[0] : result) as Job | null | false
      if (job && job.kind === 'storage_scan') {
        await publishLive(live, { type: 'storage-scan.changed', id: job.id }, 'admins', Date.now())
      }
    },
  )
}
