import type { TorrentFull } from '@shared/types/acquisition'
import { useQueryClient } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReleaseSearchError } from '@/components/release-search-dialog'
import { ApiError } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import {
  type ReleaseSearchProgress,
  type ReleaseSearchProgressHandler,
  searchMediaReleasesInSteps,
  searchResourceReleasesInSteps,
} from '@/lib/release-search'
import type { ReleaseSearchContext } from '@/lib/release-search-context'

export interface ReleaseSearchState {
  items: TorrentFull[]
  loading: boolean
  progress: ReleaseSearchProgress | null
  canSearchMore: boolean
  error: ReleaseSearchError | null
  search: () => void
  searchMore: () => void
}

const idle = { items: [], loading: true, progress: null, canSearchMore: false, error: null }

interface ReleaseSearchResult {
  items: TorrentFull[]
  canSearchMore: boolean
  error: ReleaseSearchError | null
}

export function useReleaseSearch(context: ReleaseSearchContext | null): ReleaseSearchState {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [state, setState] = useState<Omit<ReleaseSearchState, 'search' | 'searchMore'>>(idle)
  const controller = useRef<AbortController | null>(null)
  const fingerprint = context?.fingerprint
  const contextRef = useRef(context)
  contextRef.current = context

  const run = useCallback(
    (exhaustive: boolean) => {
      const current = contextRef.current
      if (!current) return
      controller.current?.abort()
      const own = new AbortController()
      controller.current = own
      setState((previous) => ({ ...previous, loading: true, error: null, progress: null }))
      const onProgress: ReleaseSearchProgressHandler = (progress, items) => {
        if (!own.signal.aborted) setState((previous) => ({ ...previous, progress, items }))
      }
      const searching =
        current.mode === 'media'
          ? searchMediaReleasesInSteps(current.search, onProgress, { exhaustive, signal: own.signal })
          : searchResourceReleasesInSteps(current.search, onProgress, { signal: own.signal })
      searching.then(
        (outcome) => {
          if (own.signal.aborted) return
          const result: ReleaseSearchResult = {
            items: outcome.items,
            canSearchMore: outcome.stoppedEarly,
            error: null,
          }
          setState({ ...result, loading: false, progress: null })
          queryClient.setQueryData(queryKeys.releaseSearch(current.fingerprint), result)
        },
        (error: unknown) => {
          if (own.signal.aborted) return
          setState({ items: [], loading: false, progress: null, canSearchMore: false, error: searchError(error, t) })
        },
      )
    },
    [t, queryClient],
  )

  useEffect(() => {
    if (!fingerprint) return
    // [spec: search/release-search-kept]
    const cached = queryClient.getQueryData<ReleaseSearchResult>(queryKeys.releaseSearch(fingerprint))
    if (cached) {
      setState({ ...cached, loading: false, progress: null })
      return
    }
    setState(idle)
    run(false)
    return () => controller.current?.abort()
  }, [fingerprint, run, queryClient])

  return { ...state, search: () => run(false), searchMore: () => run(true) }
}

function searchError(error: unknown, t: TFunction): ReleaseSearchError {
  if (error instanceof ApiError && (error.problemType === 'indexer-not-configured' || error.status === 404)) {
    return {
      title: t('indexerNotConfiguredTitle'),
      description: t('indexerNotConfiguredDescription'),
      action: t('retrySearch'),
      tone: 'configuration',
    }
  }
  if (error instanceof ApiError && error.status === 502) {
    return {
      title: t('indexerConnectionFailedTitle'),
      description: t('indexerConnectionFailedDescription'),
      action: t('retrySearch'),
      tone: 'connection',
    }
  }
  return {
    title: t('indexerSearchFailedTitle'),
    description: error instanceof Error ? error.message : t('indexerSearchFailedDescription'),
    action: t('retrySearch'),
    tone: 'generic',
  }
}
