import type { ReleaseSearchAsked } from '@shared/fulfilment-rules'
import { uniqueById } from '@shared/indexer-search'
import type { DownloadSearchTarget, ReleaseFull } from '@shared/types/acquisition'
import { ApiError, searchReleasesOnce } from '@/lib/api'

export interface ReleaseSearchProgress {
  completed: number
  total: number
  active: number
}

/** [spec: requests/manual-share-search-unavailable] */
export type ShareSearchState = 'searched' | 'unconfigured' | 'failed'

/** [spec: requests/manual-search-same-plan] */
export interface ReleaseSearchWork {
  mediaKey: string
  target?: DownloadSearchTarget
  season?: number
}

export interface ReleaseSearchOutcome {
  items: ReleaseFull[]
  asked: ReleaseSearchAsked | null
  shares?: ShareSearchState
  failedSources?: string[]
}

export type ReleaseSearchProgressHandler = (progress: ReleaseSearchProgress, results: ReleaseFull[]) => void

export async function searchReleases(
  work: ReleaseSearchWork,
  onProgress: ReleaseSearchProgressHandler,
  options: { shares?: boolean; signal?: AbortSignal } = {},
): Promise<ReleaseSearchOutcome> {
  options.signal?.throwIfAborted()
  // [spec: requests/manual-ingest-methods] [spec: requests/manual-search-shares]
  const searches = options.shares ? [work, { ...work, protocol: 'cloudshare' as const }] : [work]
  const collected: ReleaseFull[] = []
  const failedSources = new Set<string>()
  let completed = 0
  const report = () =>
    onProgress({ completed, total: searches.length, active: searches.length - completed }, uniqueById(collected))
  report()
  const settled = await Promise.allSettled(
    searches.map(async (search) => {
      try {
        const page = await searchReleasesOnce(search, options.signal)
        collected.push(...page.items)
        for (const source of page.failedSources ?? []) failedSources.add(source)
        return page
      } finally {
        completed += 1
        if (!options.signal?.aborted) report()
      }
    }),
  )
  options.signal?.throwIfAborted()
  const [torrents, shares] = settled
  if (torrents.status === 'rejected' && collected.length === 0) throw torrents.reason
  return {
    items: uniqueById(collected),
    asked: torrents.status === 'fulfilled' ? (torrents.value.search ?? null) : null,
    ...(shares ? { shares: shareState(shares) } : {}),
    ...(failedSources.size ? { failedSources: [...failedSources] } : {}),
  }
}

function shareState(result: PromiseSettledResult<unknown>): ShareSearchState {
  if (result.status === 'fulfilled') return 'searched'
  return result.reason instanceof ApiError && result.reason.problemType === 'share-indexers-not-configured'
    ? 'unconfigured'
    : 'failed'
}
