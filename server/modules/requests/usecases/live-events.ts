import { announcing, type LiveEventsGateway, type Platform, publishLive } from '@server/modules/platform'
import type { RequestsRepo } from '../ports'

export async function announceRequestChanged(deps: Pick<Platform, 'liveEvents'>): Promise<void> {
  if (deps.liveEvents) await publishLive(deps.liveEvents, { type: 'request.changed' }, 'members', Date.now())
}

export async function announceDownloadChanged(deps: Pick<Platform, 'liveEvents'>, downloadId: string): Promise<void> {
  if (deps.liveEvents) {
    await publishLive(deps.liveEvents, { type: 'download.changed', id: downloadId }, 'members', Date.now())
  }
}

export function withLiveRequests(repo: RequestsRepo, live: LiveEventsGateway | undefined): RequestsRepo {
  if (!live) return repo
  return announcing(
    repo,
    ['create', 'describe', 'transition', 'setFulfilment', 'resumeFulfilment', 'adoptForSubscription'] as const,
    async (_method, _args, result) => {
      if (result === null || result === false || (Array.isArray(result) && result.length === 0)) return
      await publishLive(live, { type: 'request.changed' }, 'members', Date.now())
    },
  )
}
