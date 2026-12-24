import type { ReleaseSearchAsked } from '@shared/fulfilment-rules'
import { uniqueById } from '@shared/indexer-search'
import type { DownloadSearchTarget, ReleaseFull } from '@shared/types/acquisition'
import { ApiError, streamReleaseSearch } from '@/shared/api'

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

/** [spec: indexing/search/manual-streamed] */
export type ReleaseSearchProgressHandler = (
  progress: ReleaseSearchProgress,
  results: ReleaseFull[],
  failedSources: string[],
) => void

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
  const indexersBySearch = searches.map(() => ({ completed: 0, total: 0 }))
  const report = () => {
    const completed = indexersBySearch.reduce((sum, count) => sum + count.completed, 0)
    const total = indexersBySearch.reduce((sum, count) => sum + count.total, 0)
    onProgress({ completed, total, active: total - completed }, uniqueById(collected), [...failedSources])
  }
  report()
  const settled = await Promise.allSettled(
    searches.map(async (search, index) => {
      try {
        return await streamReleaseSearch(
          search,
          (event) => {
            collected.push(...event.items)
            for (const source of event.failedSources) failedSources.add(source)
            indexersBySearch[index] = { completed: event.completed, total: event.total }
            if (!options.signal?.aborted) report()
          },
          options.signal,
        )
      } catch (error) {
        indexersBySearch[index] = { ...indexersBySearch[index], completed: indexersBySearch[index].total }
        if (!options.signal?.aborted) report()
        throw error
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
