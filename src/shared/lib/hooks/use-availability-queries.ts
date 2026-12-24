import { useQuery } from '@tanstack/react-query'
import { createPlayAddress, getSeasonAvailability, getTitleAvailability } from '@/shared/api'
import { isLiveConnected } from '@/shared/lib/live'
import { queryKeys } from '@/shared/lib/query-keys'

const downloadingPollMs = 5_000

export function useTitleAvailability(mediaKey: string | null) {
  return useQuery({
    queryKey: queryKeys.availability.title(mediaKey ?? ''),
    queryFn: async () => (await getTitleAvailability([mediaKey as string]))[0] ?? null,
    enabled: Boolean(mediaKey),
    refetchInterval: (query) =>
      !isLiveConnected() && query.state.data?.state === 'downloading' ? downloadingPollMs : false,
    refetchOnWindowFocus: true,
  })
}

export function useSeasonAvailability(tmdbId: number, seasonNumber: number | null) {
  return useQuery({
    queryKey: queryKeys.availability.season(tmdbId, seasonNumber ?? -1),
    queryFn: () => getSeasonAvailability(tmdbId, seasonNumber as number),
    enabled: seasonNumber !== null && tmdbId > 0,
    refetchInterval: (query) =>
      !isLiveConnected() &&
      (query.state.data?.state === 'downloading' || query.state.data?.otherEpisodes === 'downloading')
        ? downloadingPollMs
        : false,
    refetchOnWindowFocus: true,
  })
}

export function useTitlesAvailability(mediaKeys: readonly string[], options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.availability.titles(mediaKeys),
    queryFn: async () => new Map((await getTitleAvailability(mediaKeys)).map((item) => [item.mediaKey, item])),
    enabled: mediaKeys.length > 0 && options?.enabled !== false,
  })
}

const playAddressStaleMs = 60 * 60 * 1000

export function usePlayAddress(fileId: string | null) {
  return useQuery({
    queryKey: queryKeys.availability.playAddress(fileId ?? ''),
    queryFn: () => createPlayAddress(fileId as string),
    enabled: Boolean(fileId),
    staleTime: playAddressStaleMs,
    refetchInterval: playAddressStaleMs,
  })
}
