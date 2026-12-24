import type { PlayerKind } from '@shared/types/library'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getContinueWatching,
  getPlayback,
  getPlayerPreferences,
  getSeriesPlayback,
  listEmbeddedTracks,
  listFileSubtitles,
  type PlaybackTitle,
  setPlayerPreferences,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function usePlayback(title: PlaybackTitle | null) {
  return useQuery({
    queryKey: queryKeys.playback.title(title),
    queryFn: () => getPlayback(title as PlaybackTitle),
    enabled: Boolean(title),
    refetchOnWindowFocus: true,
  })
}

export function useSeriesPlayback(tmdbId: number) {
  return useQuery({
    queryKey: queryKeys.playback.series(tmdbId),
    queryFn: () => getSeriesPlayback(tmdbId),
    enabled: tmdbId > 0,
    refetchOnWindowFocus: true,
  })
}

export function useFileSubtitles(fileId: string | null) {
  return useQuery({
    queryKey: queryKeys.playback.subtitles(fileId ?? ''),
    queryFn: () => listFileSubtitles(fileId as string),
    enabled: Boolean(fileId),
    staleTime: 5 * 60 * 1000,
  })
}

export function useEmbeddedTracks(fileId: string | null) {
  return useQuery({
    queryKey: queryKeys.playback.embeddedTracks(fileId ?? ''),
    queryFn: () => listEmbeddedTracks(fileId as string),
    enabled: Boolean(fileId),
    staleTime: Infinity,
  })
}

export function usePlayerPreferences() {
  return useQuery({
    queryKey: queryKeys.playback.preferences,
    queryFn: getPlayerPreferences,
    staleTime: 10 * 60 * 1000,
  })
}

export function useSetDefaultPlayer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (defaultPlayer: PlayerKind) => setPlayerPreferences({ defaultPlayer }),
    onMutate: async (defaultPlayer) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.playback.preferences })
      const previous = queryClient.getQueryData(queryKeys.playback.preferences)
      queryClient.setQueryData(queryKeys.playback.preferences, { defaultPlayer })
      return { previous }
    },
    onError: (_error, _player, context) => {
      queryClient.setQueryData(queryKeys.playback.preferences, context?.previous)
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.playback.preferences }),
  })
}

export function useContinueWatching(language: string, limit = 12) {
  return useQuery({
    queryKey: queryKeys.playback.continueWatching(limit, language),
    queryFn: () => getContinueWatching(limit, language),
    refetchOnWindowFocus: true,
  })
}
