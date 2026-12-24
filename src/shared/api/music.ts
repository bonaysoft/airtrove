import { parseEditionKey } from '@shared/media-key'
import type { MusicChartId } from '@shared/music-charts'
import type {
  MusicAlbumDetails,
  MusicAlbumSearchItem,
  MusicArtistSearchItem,
  MusicIdSource,
  MusicIdType,
  MusicRecordingDetails,
  MusicReleaseSummary,
  MusicReleaseType,
  MusicSongSearchItem,
} from '@shared/types/metadata'
import type { CatalogAlbum, CatalogAlbumEdition, MusicChartEntry, MusicSourceItem } from '@shared/types/views'
import { readChartEntries } from './charts'
import { apiRequest, apiResourcePage, query } from './client'

export async function searchMusicAlbums(input: {
  query?: string
  artist?: string
  title?: string
  releaseType?: MusicReleaseType
  page: number
  pageSize?: number
}) {
  return apiResourcePage<MusicAlbumSearchItem>(
    `/api/catalog/albums${query({
      q: input.query,
      artist: input.artist,
      title: input.title,
      releaseType: input.releaseType,
      page: input.page,
      pageSize: input.pageSize,
    })}`,
    'Failed to search music albums.',
  )
}

export type { MusicChartId }

export async function readMusicChart(
  chartId: MusicChartId,
  input: { genre?: number; country?: string; page: number; pageSize: number },
) {
  return readChartEntries<MusicChartEntry>(chartId, input)
}

export async function getMusicAlbumDetails(mediaKey: string, includeRelated = false): Promise<MusicAlbumDetails> {
  const isEdition = parseEditionKey(mediaKey) !== null
  const resource = await apiRequest<CatalogAlbum | CatalogAlbumEdition>(
    `/api/catalog/${isEdition ? 'album-editions' : 'albums'}/${encodeURIComponent(mediaKey)}${includeRelated ? '?include=artist-albums' : ''}`,
    'Failed to load music album details.',
  )
  return albumDetails(resource, 'preferredEdition' in resource ? resource.preferredEdition : resource)
}

export async function getMusicAlbum(mediaKey: string): Promise<CatalogAlbum> {
  return apiRequest<CatalogAlbum>(
    `/api/catalog/albums/${encodeURIComponent(mediaKey)}?include=artist-albums`,
    'Failed to load music album details.',
  )
}

export async function getMusicAlbumEdition(mediaKey: string): Promise<CatalogAlbumEdition> {
  return apiRequest<CatalogAlbumEdition>(
    `/api/catalog/album-editions/${encodeURIComponent(mediaKey)}`,
    'Failed to load music album details.',
  )
}

export function preferredEditionKey(album: CatalogAlbum): string | null {
  if (album.preferredEdition) return album.preferredEdition.mediaKey
  const link = album.links.preferredEdition
  if (!link) return null
  const key = decodeURIComponent(link.slice(link.lastIndexOf('/') + 1))
  return parseEditionKey(key) ? key : null
}

export function albumDetails(
  resource: CatalogAlbum | CatalogAlbumEdition,
  edition: CatalogAlbumEdition | null,
): MusicAlbumDetails {
  const releaseMbid = edition ? parseEditionKey(edition.mediaKey) : null
  const preferredRelease: MusicReleaseSummary | null =
    edition && releaseMbid
      ? {
          mediaKey: edition.mediaKey,
          mbid: releaseMbid,
          title: edition.title,
          date: edition.releaseDate,
          country: edition.country,
          status: edition.status,
          barcode: edition.barcode,
          formats: edition.formats,
        }
      : null
  return {
    ...resource,
    detailMediaKey: resource.mediaKey,
    releaseMbid,
    preferredRelease,
    releases: preferredRelease ? [preferredRelease] : [],
    releaseDate: edition?.releaseDate ?? resource.firstReleaseDate,
    country: edition?.country ?? null,
    barcode: edition?.barcode ?? null,
    formats: edition?.formats ?? [],
    aliases: edition?.aliases ?? resource.aliases,
    coverArt: edition?.coverArt ?? resource.coverArt,
    media: edition?.discs ?? [],
  }
}

export async function searchMusicArtists(q: string) {
  return (
    await apiRequest<{ items: MusicArtistSearchItem[] }>(
      `/api/catalog/artists${query({ q })}`,
      'Failed to search music artists.',
    )
  ).items
}

export async function searchMusicSongs(q: string) {
  return (
    await apiRequest<{ items: MusicSongSearchItem[] }>(
      `/api/catalog/songs${query({ q })}`,
      'Failed to search music songs.',
    )
  ).items
}

export async function getMusicRecording(mediaKey: string): Promise<MusicRecordingDetails> {
  return apiRequest<MusicRecordingDetails>(
    `/api/catalog/recordings/${encodeURIComponent(mediaKey)}`,
    'Failed to load the song.',
  )
}

export async function getMusicSourceItem(
  source: MusicIdSource,
  type: MusicIdType,
  id: string,
): Promise<MusicSourceItem> {
  return apiRequest<MusicSourceItem>(
    `/api/catalog/music-source-items/${source}/${type}/${encodeURIComponent(id)}`,
    'Failed to check the item.',
  )
}
