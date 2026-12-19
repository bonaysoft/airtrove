import {
  buildTitleSearches,
  filterExactMediaMatches,
  getResourceSearchQueries,
  type ReleaseMatchCriteria,
  type ReleaseTitleSearchKind,
  type ResourceDownloadSearchInput,
  scoreResourceResults,
  uniqueReleases,
} from '@shared/indexer-search'
import type { DownloadSearchTarget, ReleaseFull } from '@shared/types/acquisition'
import { ApiError, searchIndexerOnce } from '@/lib/api'

export interface ReleaseSearchProgress {
  completed: number
  total: number
  active: number
  phase: 'automatic' | 'exhaustive' | 'fallback'
  steps: ReleaseSearchStepProgress[]
}

export interface ReleaseSearchStepProgress {
  id: string
  query: string
  kind: ReleaseSearchStepKind
  status: 'pending' | 'running' | 'completed' | 'failed'
  resultCount: number | null
}

export type ReleaseSearchStepKind = ReleaseTitleSearchKind | 'targeted' | 'fallback'

/** [spec: requests/manual-share-search-unavailable] */
export type ShareSearchState = 'searched' | 'unconfigured' | 'failed'

export interface ReleaseSearchOutcome {
  items: ReleaseFull[]
  stoppedEarly: boolean
  shares?: ShareSearchState
}

export interface MediaReleaseSearchOptions {
  exhaustive?: boolean
  shares?: boolean
  signal?: AbortSignal
}

export type ReleaseSearchProgressHandler = (progress: ReleaseSearchProgress, results: ReleaseFull[]) => void

interface SearchTask {
  mediaKey?: string
  query: string
  kind: ReleaseSearchStepKind
  searchType?: 'search' | 'audiosearch' | 'booksearch'
  categories?: number[]
  target?: DownloadSearchTarget
  protocol?: 'cloudshare'
}

export const automaticReleaseResultLimit = 30
const supplementarySearchBatchSize = 2
const resourceSearchConcurrency = 3

export async function searchMediaReleasesInSteps(
  input: ReleaseMatchCriteria,
  onProgress: ReleaseSearchProgressHandler,
  options: MediaReleaseSearchOptions = {},
): Promise<ReleaseSearchOutcome> {
  const searches = buildTitleSearches(input)
  const collected: ReleaseFull[] = []
  const getResults = (items: ReleaseFull[]) => uniqueReleases(filterExactMediaMatches(items, input))
  let firstError: Error | null = null
  const preferred = searches.filter((search) => search.titleKind === 'original' || search.titleKind === 'english')
  const supplemental = searches.filter((search) => search.titleKind !== 'original' && search.titleKind !== 'english')
  const batches = [
    preferred,
    ...Array.from({ length: Math.ceil(supplemental.length / supplementarySearchBatchSize) }, (_, index) =>
      supplemental.slice(index * supplementarySearchBatchSize, (index + 1) * supplementarySearchBatchSize),
    ),
  ]

  const shareResults: Array<Error | null> = []
  const shareState = (): ShareSearchState | undefined => {
    if (!options.shares) return undefined
    if (
      shareResults.some((error) => error instanceof ApiError && error.problemType === 'share-indexers-not-configured')
    )
      return 'unconfigured'
    return shareResults.length > 0 && shareResults.every(Boolean) ? 'failed' : 'searched'
  }

  for (const [batchIndex, searchesInBatch] of batches.entries()) {
    const titles = searchesInBatch.map((search) => ({
      mediaKey: input.tmdbId && input.kind ? `tmdb:${input.kind}:${input.tmdbId}` : undefined,
      query: search.query,
      kind: search.titleKind,
    }))
    // [spec: requests/manual-ingest-methods] [spec: requests/manual-search-shares]
    const batch = options.shares
      ? [...titles, ...titles.map((search) => ({ ...search, protocol: 'cloudshare' as const }))]
      : titles
    const error = await runSearches(
      batch,
      options.exhaustive ? 'exhaustive' : 'automatic',
      collected,
      onProgress,
      getResults,
      batch.length,
      options.signal,
      (search, failure) => {
        if (search.protocol) shareResults.push(failure)
      },
    )
    firstError ??= error

    const results = getResults(collected)
    if (!options.exhaustive && results.length >= automaticReleaseResultLimit && batchIndex < batches.length - 1) {
      return { items: results, stoppedEarly: true, shares: shareState() }
    }
  }

  const results = getResults(collected)
  if (results.length === 0 && firstError && collected.length === 0) throw firstError
  return { items: results, stoppedEarly: false, shares: shareState() }
}

export async function searchResourceReleasesInSteps(
  input: ResourceDownloadSearchInput,
  onProgress: ReleaseSearchProgressHandler,
  options: Pick<MediaReleaseSearchOptions, 'signal'> = {},
): Promise<ReleaseSearchOutcome> {
  const collected: ReleaseFull[] = []
  const targeted = getResourceSearchQueries(input, true).map((search) => ({
    ...search,
    mediaKey: input.mediaKey,
    target: input.target,
    kind: 'targeted' as const,
  }))
  const primaryError = await runSearches(
    targeted,
    'automatic',
    collected,
    onProgress,
    (items) => scoreResourceResults(items, input),
    resourceSearchConcurrency,
    options.signal,
  )
  const primaryResults = scoreResourceResults(collected, input)
  if (!collected.length && primaryError) throw primaryError
  return { items: primaryResults, stoppedEarly: false }
}

async function runSearches(
  searches: SearchTask[],
  phase: ReleaseSearchProgress['phase'],
  collected: ReleaseFull[],
  onProgress: ReleaseSearchProgressHandler,
  getResults: (items: ReleaseFull[]) => ReleaseFull[],
  concurrency: number,
  signal?: AbortSignal,
  onSettled?: (search: SearchTask, error: Error | null) => void,
): Promise<Error | null> {
  signal?.throwIfAborted()
  let firstError: Error | null = null
  let nextIndex = 0
  let active = 0
  let completed = 0
  const steps: ReleaseSearchStepProgress[] = searches.map((search, index) => ({
    id: `${phase}-${index}-${search.protocol ?? 'torrent'}-${search.query}`,
    query: search.query,
    kind: search.kind,
    status: 'pending',
    resultCount: null,
  }))

  if (searches.length === 0) return null

  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const emit = () => {
      if (signal?.aborted) return
      onProgress(
        { completed, total: searches.length, active, phase, steps: steps.map((step) => ({ ...step })) },
        getResults(collected),
      )
    }

    const startNext = () => {
      while (!signal?.aborted && active < concurrency && nextIndex < searches.length) {
        const index = nextIndex
        nextIndex += 1
        active += 1
        steps[index] = { ...steps[index], status: 'running' }
        emit()

        void searchIndexerOnce(
          {
            mediaKey: searches[index].mediaKey,
            query: searches[index].query,
            searchType: searches[index].searchType,
            categories: searches[index].categories,
            target: searches[index].target,
            protocol: searches[index].protocol,
          },
          signal,
        )
          .then((payload) => {
            const previousResultCount = getResults(collected).length
            collected.push(...payload.results)
            const resultCount = getResults(collected).length - previousResultCount
            steps[index] = { ...steps[index], status: 'completed', resultCount }
            onSettled?.(searches[index], null)
          })
          .catch((error) => {
            const failure = error instanceof Error ? error : new Error('Indexer search failed.')
            // ! A share search that fails is reported as a notice; it never fails the search for torrents.
            if (!searches[index].protocol) firstError ??= failure
            steps[index] = { ...steps[index], status: 'failed', resultCount: 0 }
            onSettled?.(searches[index], failure)
          })
          .finally(() => {
            active -= 1
            completed += 1
            emit()
            if (completed === searches.length) {
              signal?.removeEventListener('abort', abort)
              resolve()
              return
            }
            startNext()
          })
      }
    }

    startNext()
  })

  return firstError
}
