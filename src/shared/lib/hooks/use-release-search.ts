import type { ReleaseSearchAsked } from '@shared/fulfilment-rules'
import type { ReleaseFull } from '@shared/types/acquisition'
import { useQueryClient } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import {
  type ReleaseSearchProgress,
  type ReleaseSearchProgressHandler,
  type ShareSearchState,
  searchReleases,
} from '@/shared/lib/release-search'
import type { ReleaseSearchContext } from '@/shared/lib/release-search-context'
import type { ReleaseSearchError } from '@/shared/ui/release-search-dialog'

export interface ReleaseSearchState {
  items: ReleaseFull[]
  loading: boolean
  progress: ReleaseSearchProgress | null
  asked: ReleaseSearchAsked | null
  error: ReleaseSearchError | null
  shares: ShareSearchState | null
  failedSources: string[]
  search: () => void
}

const idle = { items: [], loading: true, progress: null, asked: null, error: null, shares: null, failedSources: [] }

interface ReleaseSearchResult {
  items: ReleaseFull[]
  asked: ReleaseSearchAsked | null
  error: ReleaseSearchError | null
  shares: ShareSearchState | null
  failedSources: string[]
}

export function useReleaseSearch(context: ReleaseSearchContext | null): ReleaseSearchState {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [state, setState] = useState<Omit<ReleaseSearchState, 'search'>>(idle)
  const controller = useRef<AbortController | null>(null)
  const fingerprint = context?.fingerprint
  const contextRef = useRef(context)
  contextRef.current = context

  const run = useCallback(() => {
    const current = contextRef.current
    if (!current) return
    controller.current?.abort()
    const own = new AbortController()
    controller.current = own
    setState((previous) => ({ ...previous, loading: true, error: null, progress: null, failedSources: [] }))
    // [spec: indexing/search/manual-streamed]
    const onProgress: ReleaseSearchProgressHandler = (progress, items, failedSources) => {
      if (!own.signal.aborted) setState((previous) => ({ ...previous, progress, items, failedSources }))
    }
    searchReleases(current.search, onProgress, { shares: current.shares, signal: own.signal }).then(
      (outcome) => {
        if (own.signal.aborted) return
        const result: ReleaseSearchResult = {
          items: outcome.items,
          asked: outcome.asked,
          error: null,
          shares: outcome.shares ?? null,
          failedSources: outcome.failedSources ?? [],
        }
        setState({ ...result, loading: false, progress: null })
        queryClient.setQueryData(queryKeys.releaseSearch(current.fingerprint), result)
      },
      (error: unknown) => {
        if (own.signal.aborted) return
        setState({
          items: [],
          loading: false,
          progress: null,
          asked: null,
          error: searchError(error, t),
          shares: null,
          failedSources: [],
        })
      },
    )
  }, [t, queryClient])

  useEffect(() => {
    if (!fingerprint) return
    // [spec: search/release-search-kept]
    const cached = queryClient.getQueryData<ReleaseSearchResult>(queryKeys.releaseSearch(fingerprint))
    if (cached) {
      setState({ ...cached, loading: false, progress: null })
      return
    }
    setState(idle)
    run()
    return () => controller.current?.abort()
  }, [fingerprint, run, queryClient])

  return { ...state, search: run }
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
