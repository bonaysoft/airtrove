import type { MusicLibraryLinks } from '@server/modules/library'
import type { RequestRecord } from '@server/modules/requests'
import { requestStage } from '@server/modules/requests'
import { readMusicLibraryState, readPlaylist } from '@server/modules/shelf'
import { getSubscription, syncedPlaylistOfList } from '@server/modules/subscriptions'
import { airMetaIdOf } from '@shared/media-key'
import type { LibraryBook } from '@shared/types/library'
import type { MusicTrackRequest } from '@shared/types/requests'
import type { PlaylistPage } from '@shared/types/views'
import type { Deps } from './deps'

export async function readPlaylistPage(deps: Deps, userId: string, playlistId: string): Promise<PlaylistPage> {
  const { playlist, songs } = await readPlaylist(deps, userId, playlistId)
  const songKeys = [...songs.values()].map((song) => song.mediaKey)
  const [synced, requests] = await Promise.all([
    playlist.media === 'music' ? syncedPlaylistOfList(deps, userId, playlist.id) : null,
    requestsByKey(deps, userId, songKeys),
  ])
  return {
    ...playlist,
    entries: playlist.entries.map((entry) => {
      if (entry.kind !== 'track') return entry
      return { ...entry, request: requests.get(entry.mediaKey) ?? null }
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

export async function requestsByKey(
  deps: Deps,
  userId: string,
  songKeys: string[],
): Promise<Map<string, MusicTrackRequest>> {
  if (songKeys.length === 0) return new Map()
  const found = new Map<string, MusicTrackRequest>()
  for (const request of await deps.requestsRepo.listForRequester(userId, songKeys)) {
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
  const artist = airMetaIdOf(mediaKey, 'artist') !== null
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
