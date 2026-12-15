import {
  type LibraryAlbumDetails,
  type LibraryAlbumsPage,
  type LibraryArtist,
  type LibraryTrack,
  MUSIC_LIBRARY_ALBUM_ORDER_BY,
  type MusicLibraryAlbumSort,
  type Paged,
  type TrackLyrics,
} from '@shared/types/library'
import type { MusicArtistDetails } from '@shared/types/metadata'
import { ApiError, apiRequest, query } from './client'

export const MUSIC_LIBRARY_PAGE_SIZE = 100
export const RECORDING_KEYS_PER_PAGE = 100

export function listLibraryAlbums(input: {
  page: number
  pageSize?: number
  genre?: string
  sort?: MusicLibraryAlbumSort
}): Promise<LibraryAlbumsPage> {
  return apiRequest<LibraryAlbumsPage>(
    `/api/music-library/albums${query({
      page: input.page,
      pageSize: input.pageSize ?? 50,
      genre: input.genre,
      orderBy: input.sort ? MUSIC_LIBRARY_ALBUM_ORDER_BY[input.sort] : undefined,
    })}`,
    'Failed to load the music library.',
  )
}

export function listLibraryArtists(page: number): Promise<Paged<LibraryArtist>> {
  return apiRequest<Paged<LibraryArtist>>(
    `/api/music-library/artists${query({ page, pageSize: 50 })}`,
    'Failed to load the artists.',
  )
}

export function listLibraryTracks(input: {
  page: number
  genre?: string
  recordingKeys?: string[]
}): Promise<Paged<LibraryTrack>> {
  return apiRequest<Paged<LibraryTrack>>(
    `/api/music-library/tracks${query({
      page: input.page,
      pageSize: MUSIC_LIBRARY_PAGE_SIZE,
      genre: input.genre,
      recordingKeys: input.recordingKeys?.join(','),
    })}`,
    'Failed to load the songs.',
  )
}

export async function getLibraryAlbum(albumKey: string): Promise<LibraryAlbumDetails | null> {
  try {
    return await apiRequest<LibraryAlbumDetails>(
      `/api/music-library/albums/${encodeURIComponent(albumKey)}`,
      'Failed to load the album.',
    )
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

export async function getTrackLyrics(trackId: string): Promise<TrackLyrics | null> {
  try {
    return await apiRequest<TrackLyrics>(
      `/api/music-library/tracks/${encodeURIComponent(trackId)}/lyrics`,
      'Failed to load the lyrics.',
    )
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

export async function getMusicArtist(artistKey: string): Promise<MusicArtistDetails> {
  return apiRequest<MusicArtistDetails>(
    `/api/catalog/artists/${encodeURIComponent(artistKey)}`,
    'Failed to load the artist.',
  )
}

export function getMusicPageState(mediaKey: string, requestedKey?: string, artistKey?: string) {
  const query = new URLSearchParams()
  if (requestedKey && requestedKey !== mediaKey) query.set('requestedKey', requestedKey)
  if (artistKey) query.set('artistKey', artistKey)
  return apiRequest<import('@shared/types/views').MusicPageState>(
    `/api/music-library/page-states/${encodeURIComponent(mediaKey)}?${query}`,
    'Failed to load music library state.',
  )
}
