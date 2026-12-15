import type { MusicLibraryLinks, SongRecord } from '@server/modules/library'
import type { RequestRecord } from '@server/modules/requests'
import { requestStage } from '@server/modules/requests'
import { readMusicLibraryState, readPlaylist } from '@server/modules/shelf'
import { getSubscription, syncedPlaylistOfList } from '@server/modules/subscriptions'
import { parseMusicBrainzArtistKey } from '@shared/media-key'
import type { LibraryBook } from '@shared/types/library'
import type { MusicTrackRequest } from '@shared/types/requests'
import type { MusicAvailabilityReason, MusicDownloadStatus } from '@shared/types/shelf'
import type { PlaylistPage } from '@shared/types/views'
import type { Deps } from './deps'

interface SongAvailability {
  status: MusicDownloadStatus
  reason: MusicAvailabilityReason | null
}

export async function readPlaylistPage(deps: Deps, userId: string, playlistId: string): Promise<PlaylistPage> {
  const { playlist, songs } = await readPlaylist(deps, userId, playlistId)
  const recordingKeys = [...songs.values()].flatMap((song) =>
    song.musicbrainz.recordingKey ? [song.musicbrainz.recordingKey] : [],
  )
  const [synced, availability, requests] = await Promise.all([
    playlist.media === 'music' ? syncedPlaylistOfList(deps, userId, playlist.id) : null,
    availabilityOf(deps, [...songs.values()]),
    requestsByKey(deps, userId, recordingKeys),
  ])
  return {
    ...playlist,
    entries: playlist.entries.map((entry) => {
      if (entry.kind !== 'track') return entry
      const song = songs.get(entry.entryId)
      const recordingKey = song?.musicbrainz.recordingKey
      return {
        ...entry,
        request: recordingKey ? (requests.get(recordingKey) ?? null) : null,
        availability: (song && availability.get(song.id)) ?? { status: 'unknown', reason: null },
      }
    }),
    source: synced
      ? {
          provider: synced.provider,
          ownerName: synced.ownerName,
          lastSyncedAt:
            synced.subscription.checkedAt === null ? null : new Date(synced.subscription.checkedAt).toISOString(),
        }
      : null,
  }
}

async function availabilityOf(deps: Deps, songs: SongRecord[]): Promise<Map<string, SongAvailability>> {
  const found = new Map<string, SongAvailability>()
  const byProvider = new Map<string, SongRecord[]>()
  for (const song of songs) byProvider.set(song.provider, [...(byProvider.get(song.provider) ?? []), song])
  for (const [provider, group] of byProvider) {
    if (provider === 'musicbrainz') continue
    const source = await deps.musicSourcesRepo.findByPlatform(provider)
    if (!source) continue
    const answers = await deps.songAvailabilityRepo.forItems(
      source.id,
      group.map((song) => song.id),
    )
    for (const [itemId, answer] of answers) found.set(itemId, { status: answer.status, reason: answer.reason })
  }
  return found
}

export async function requestsByKey(
  deps: Deps,
  userId: string,
  recordingKeys: string[],
): Promise<Map<string, MusicTrackRequest>> {
  if (recordingKeys.length === 0) return new Map()
  const found = new Map<string, MusicTrackRequest>()
  for (const request of await deps.requestsRepo.listForRequester(userId, recordingKeys)) {
    if (!found.has(request.mediaKey)) found.set(request.mediaKey, { id: request.id, stage: requestStage(request) })
  }
  return found
}

export async function readMusicPageState(
  deps: Deps,
  userId: string,
  mediaKey: string,
  requestedKey: string | undefined,
  artistKey: string | undefined,
  links: MusicLibraryLinks,
) {
  const artist = Boolean(parseMusicBrainzArtistKey(mediaKey))
  const keys = [mediaKey, ...(requestedKey ? [requestedKey] : [])]
  const [requests, follow, held, albumRequests] = await Promise.all([
    artist ? [] : deps.requestsRepo.listForItems(userId, keys),
    artist ? getSubscription(deps, userId, mediaKey) : null,
    readMusicLibraryState(deps, userId, mediaKey, requestedKey, artistKey, links),
    artist ? deps.requestsRepo.listOpenOfTypes(['MusicAlbum']) : [],
  ])
  return {
    request: requests.find((request) => request.status !== 'rejected') ?? null,
    follow,
    ...held,
    albumRequests,
  }
}

export function heldBooksByAuthor(books: LibraryBook[], id: string): LibraryBook[] {
  return books.filter(
    ({ authorIds, authorRefs }) => authorIds?.includes(id) || authorRefs?.some((author) => author.id === id),
  )
}

export function listOpenBookRequests(deps: Deps): Promise<RequestRecord[]> {
  return deps.requestsRepo.listOpenOfTypes(['Book', 'AudioBook'])
}
