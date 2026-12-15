import type { LibraryTrack, MusicLibraryAlbumSort } from '@shared/types/library'
import type { MusicAlbumDetails, MusicIdSource, MusicIdType } from '@shared/types/metadata'
import type { MusicFavoriteTrackInput, MusicReleaseKind } from '@shared/types/shelf'
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  apiEveryPage,
  getFavoriteSongs,
  getLibraryAlbum,
  getMusicArtist,
  getMusicPageState,
  getMusicRecording,
  getMusicSourceItem,
  getTrackLyrics,
  listLibraryAlbums,
  listLibraryArtists,
  listLibraryTracks,
  listSavedWorks,
  nextPage,
  RECORDING_KEYS_PER_PAGE,
  setFavoriteSong,
} from '@/lib/api'
import { pollUnlessLive } from '@/lib/live'
import { queryKeys } from '@/lib/query-keys'

export function useTrackLyrics(trackId: string | null) {
  return useQuery({
    queryKey: queryKeys.music.drive.lyrics(trackId ?? ''),
    queryFn: () => getTrackLyrics(trackId as string),
    enabled: trackId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
}

export function useLibraryAlbums(input: { genre?: string; sort: MusicLibraryAlbumSort }) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.music.drive.albums, input],
    queryFn: ({ pageParam }) => listLibraryAlbums({ ...input, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    placeholderData: keepPreviousData,
  })
}

export function useLibraryArtists(enabled = true) {
  return useInfiniteQuery({
    queryKey: queryKeys.music.drive.artists,
    queryFn: ({ pageParam }) => listLibraryArtists(pageParam),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    enabled,
  })
}

export function useLibraryTracks(input: { genre?: string }, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.music.drive.tracks, input],
    queryFn: ({ pageParam }) => listLibraryTracks({ ...input, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    placeholderData: keepPreviousData,
    enabled,
  })
}

export function useLibraryTracksOf(recordingKeys: string[], enabled = true) {
  const keys = [...new Set(recordingKeys)].sort()
  return useQuery({
    queryKey: [...queryKeys.music.drive.tracks, 'recordings', keys],
    queryFn: async () => {
      const found: LibraryTrack[] = []
      for (let start = 0; start < keys.length; start += RECORDING_KEYS_PER_PAGE) {
        const chunk = keys.slice(start, start + RECORDING_KEYS_PER_PAGE)
        found.push(...(await apiEveryPage((page) => listLibraryTracks({ page, recordingKeys: chunk }))))
      }
      return found
    },
    enabled: enabled && keys.length > 0,
  })
}

export function useLibraryAlbum(albumKey: string | null, poll = false) {
  return useQuery({
    queryKey: queryKeys.music.drive.album(albumKey ?? ''),
    queryFn: () => getLibraryAlbum(albumKey ?? ''),
    enabled: Boolean(albumKey),
    refetchInterval: pollUnlessLive(poll ? 15_000 : false),
  })
}

export function useMusicArtist(artistKey: string | null) {
  return useQuery({
    queryKey: queryKeys.music.artist(artistKey ?? ''),
    queryFn: () => getMusicArtist(artistKey ?? ''),
    enabled: Boolean(artistKey),
    staleTime: 10 * 60_000,
  })
}

export function useMusicRecording(mediaKey: string) {
  return useQuery({
    queryKey: queryKeys.music.recording(mediaKey),
    queryFn: () => getMusicRecording(mediaKey),
    staleTime: 10 * 60_000,
  })
}

export function useMusicSourceItem(source: MusicIdSource, type: MusicIdType, id: string) {
  return useQuery({
    queryKey: queryKeys.music.sourceItem(source, type, id),
    queryFn: () => getMusicSourceItem(source, type, id),
    retry: false,
  })
}

export function albumKeyOf(album: Pick<MusicAlbumDetails, 'releaseGroupMbid'>): string {
  return `musicbrainz:release-group:${album.releaseGroupMbid}`
}

export function useSavedAlbums() {
  const albums = useQuery({ queryKey: queryKeys.music.library('album'), queryFn: () => listSavedWorks('music') })
  return { albums }
}

export function useFavoriteSongs(favoriteKeys?: string[], enabled = true) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const favorites = useQuery({
    queryKey: queryKeys.music.favorites,
    queryFn: getFavoriteSongs,
    enabled: enabled && favoriteKeys === undefined,
  })
  const mutation = useMutation({
    mutationFn: ({ mediaKey, track }: { mediaKey: string; track: MusicFavoriteTrackInput | null }) =>
      setFavoriteSong(mediaKey, track),
    onSuccess: async (_payload, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['music', 'library'] }),
        queryClient.invalidateQueries({ queryKey: ['music', 'drive', 'page'] }),
      ])
      toast.success(variables.track ? t('favoriteSongAdded') : t('favoriteSongRemoved'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('favoriteSongFailed')),
  })
  const has = (mediaKey: string) =>
    favoriteKeys?.includes(mediaKey) ?? favorites.data?.some((song) => song.mediaKey === mediaKey) ?? false
  return {
    favorites,
    has,
    pendingMediaKey: mutation.isPending ? mutation.variables?.mediaKey : null,
    toggle: (track: MusicFavoriteTrackInput) =>
      mutation.mutate({ mediaKey: track.mediaKey, track: has(track.mediaKey) ? null : track }),
    unlike: (mediaKey: string) => mutation.mutate({ mediaKey, track: null }),
  }
}

export function favoriteKey(releaseGroupMbid: string, disc: number, position: number, recordingKey: string | null) {
  return recordingKey ?? `musicbrainz:recording:${releaseGroupMbid}:${disc}:${position}`
}

export function favoriteTrackInput(
  album: Pick<
    MusicAlbumDetails,
    'releaseGroupMbid' | 'title' | 'artist' | 'releaseDate' | 'firstReleaseDate' | 'primaryType' | 'coverArt'
  >,
  track: {
    discNumber: number
    trackNumber: number
    title: string
    recordingKey: string | null
    durationMs: number | null
    isrcs?: string[]
  },
): MusicFavoriteTrackInput {
  const mediaKey = favoriteKey(album.releaseGroupMbid, track.discNumber, track.trackNumber, track.recordingKey)
  const coverUrl = album.coverArt.frontThumbnailUrl ?? album.coverArt.frontUrl
  return {
    provider: 'musicbrainz',
    externalId: mediaKey.slice('musicbrainz:recording:'.length),
    mediaKey,
    title: track.title,
    artists: album.artist ? [album.artist] : [],
    release: {
      id: `musicbrainz:${album.releaseGroupMbid}`,
      provider: 'musicbrainz',
      externalId: album.releaseGroupMbid,
      title: album.title,
      artists: album.artist ? [album.artist] : [],
      releaseDate: album.releaseDate ?? album.firstReleaseDate,
      releaseType: releaseKind(album.primaryType),
      providerReleaseType: album.primaryType,
      coverUrl,
      discNumber: track.discNumber,
      trackNumber: track.trackNumber,
    },
    coverUrl,
    durationMs: track.durationMs,
    isrcs: track.isrcs ?? [],
  }
}

export function libraryTrackFavorite(track: LibraryTrack): MusicFavoriteTrackInput {
  if (track.albumKey === null) {
    return {
      provider: 'musicbrainz',
      externalId: track.recordingKey.slice('musicbrainz:recording:'.length),
      mediaKey: track.recordingKey,
      title: track.title,
      artists: track.artist ? [track.artist] : [],
      release: null,
      coverUrl: track.coverUrl,
      durationMs: track.durationMs,
      isrcs: [],
    }
  }
  const releaseGroupMbid = track.albumKey.split(':').at(-1) ?? ''
  return favoriteTrackInput(
    {
      releaseGroupMbid,
      title: track.albumTitle,
      artist: track.artist,
      releaseDate: null,
      firstReleaseDate: null,
      primaryType: 'Album',
      coverArt: { frontUrl: track.coverUrl, frontThumbnailUrl: track.coverUrl, backUrl: null, backThumbnailUrl: null },
    },
    {
      discNumber: track.discNumber,
      trackNumber: track.trackNumber ?? 0,
      title: track.title,
      recordingKey: track.recordingKey,
      durationMs: track.durationMs,
    },
  )
}

function releaseKind(value: string | null): MusicReleaseKind {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'album' || normalized === 'single' || normalized === 'ep' || normalized === 'broadcast')
    return normalized
  return normalized ? 'other' : 'unknown'
}

export function useMusicPageState(mediaKey: string | null, requestedKey?: string, artistKey?: string) {
  return useQuery({
    queryKey: ['music', 'drive', 'page', mediaKey, requestedKey, artistKey],
    queryFn: () => getMusicPageState(mediaKey ?? '', requestedKey, artistKey),
    enabled: Boolean(mediaKey),
    refetchInterval: (query) => pollUnlessLive(query.state.data?.request?.stage === 'downloading' ? 15_000 : false)(),
  })
}
