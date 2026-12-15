import type { SongInput } from '@server/modules/library'
import type { MusicTrackRequest } from '@shared/types/requests'
import type { MusicCollectionSummary, MusicFavoriteTrackInput, MusicLibraryTrack } from '@shared/types/shelf'
import type { ListEntry, SongList } from '../ports'
import type { ShelfDeps } from './deps'

export const LIKED_SONGS = { provider: 'library', externalId: 'favorite-songs', title: 'Favorite Songs' } as const

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())

export interface ServiceSong {
  provider: string
  externalId: string
  title: string
  artists: string[]
  coverUrl: string | null
  durationMs: number | null
  release: {
    externalId: string
    title: string
    artists: string[]
    releaseDate: string | null
    coverUrl: string | null
    discNumber: number | null
    trackNumber: number | null
  } | null
}

export function songInput(track: ServiceSong, refreshed = false): SongInput {
  return {
    provider: track.provider,
    externalId: track.externalId,
    title: track.title,
    artists: track.artists,
    coverUrl: track.coverUrl,
    durationMs: track.durationMs,
    album: track.release
      ? {
          externalId: track.release.externalId,
          title: track.release.title,
          artists: track.release.artists,
          releaseDate: track.release.releaseDate,
          coverUrl: track.release.coverUrl,
          discNumber: track.release.discNumber,
          trackNumber: track.release.trackNumber,
          refreshed,
        }
      : null,
  }
}

export interface ListSource {
  provider: string
  externalId: string
  title: string
  description: string | null
  coverUrl: string | null
  ownerName: string | null
  remoteUpdatedAt: number | null
  syncedAt: number | null
}

export interface SongFetchState {
  status: MusicLibraryTrack['downloadStatus']
  reason: MusicLibraryTrack['downloadReason']
  providerCode: string | null
  checkedAt: number | null
}

export function listSongLists(deps: ShelfDeps, userId: string): Promise<Array<SongList & { songCount: number }>> {
  return deps.songListsRepo.list(userId)
}

export async function readSongList(
  deps: ShelfDeps,
  userId: string,
  listId: string,
): Promise<{ list: SongList; entries: ListEntry[] } | null> {
  const list = await deps.songListsRepo.get(userId, listId)
  if (!list) return null
  return { list, entries: await deps.songListsRepo.entries(listId) }
}

export async function isSongListedBy(deps: Pick<ShelfDeps, 'songListsRepo'>, userId: string, itemId: string) {
  for (const list of await deps.songListsRepo.list(userId)) {
    if ((await deps.songListsRepo.has(list.id, [itemId])).has(itemId)) return true
  }
  return false
}

export function songListSummary(list: SongList, songCount: number, source: ListSource | null): MusicCollectionSummary {
  const common = {
    id: list.id,
    trackCount: songCount,
    libraryAddedAt: iso(list.createdAt),
    createdAt: new Date(list.createdAt).toISOString(),
    updatedAt: new Date(list.updatedAt).toISOString(),
  }
  if (!source) {
    return {
      ...common,
      kind: 'favorites',
      provider: LIKED_SONGS.provider,
      externalId: LIKED_SONGS.externalId,
      title: LIKED_SONGS.title,
      description: null,
      coverUrl: null,
      ownerName: null,
      remoteUpdatedAt: null,
      lastSyncedAt: common.updatedAt,
    }
  }
  return {
    ...common,
    kind: 'playlist',
    provider: source.provider,
    externalId: source.externalId,
    title: source.title,
    description: source.description,
    coverUrl: source.coverUrl,
    ownerName: source.ownerName,
    remoteUpdatedAt: iso(source.remoteUpdatedAt),
    lastSyncedAt: iso(source.syncedAt),
  }
}

export function songListTrack(
  entry: ListEntry,
  position: number,
  fetchState: SongFetchState | undefined,
  request: MusicTrackRequest | null,
): MusicLibraryTrack {
  const { song } = entry
  return {
    id: song.id,
    provider: song.provider,
    externalId: song.externalId,
    mediaKey: song.mediaKey,
    title: song.title,
    artists: song.artists,
    release: song.album
      ? {
          id: song.album.id,
          provider: song.provider,
          externalId: song.album.externalId,
          title: song.album.title,
          artists: song.album.artists,
          releaseDate: song.album.releaseDate,
          releaseType: 'unknown',
          providerReleaseType: null,
          coverUrl: song.album.coverUrl,
          discNumber: song.album.discNumber,
          trackNumber: song.album.trackNumber,
        }
      : null,
    coverUrl: song.coverUrl,
    durationMs: song.durationMs,
    isrcs: [],
    musicbrainz: song.musicbrainz,
    downloadStatus: fetchState?.status ?? 'unknown',
    downloadReason: fetchState?.reason ?? null,
    downloadProviderCode: fetchState?.providerCode ?? null,
    downloadCheckedAt: iso(fetchState?.checkedAt ?? null),
    position,
    addedAt: new Date(entry.addedAt).toISOString(),
    held: song.held,
    request,
  }
}

export async function deleteSongList(deps: ShelfDeps, userId: string, listId: string): Promise<boolean> {
  const list = await deps.songListsRepo.get(userId, listId)
  if (!list) return false
  await deps.songListsRepo.delete(listId)
  return true
}

export async function setFavoriteSong(
  deps: ShelfDeps,
  userId: string,
  track: MusicFavoriteTrackInput,
  selected: boolean,
): Promise<string> {
  const liked = await deps.songListsRepo.likedSongs(userId)
  if (selected) await deps.songListsRepo.add(liked.id, await songItem(deps, track))
  else {
    const song = await deps.songsRepo.findByMediaKey(track.mediaKey)
    if (song) await deps.songListsRepo.remove(liked.id, song.id)
  }
  return liked.id
}

export async function removeFavoriteSong(deps: ShelfDeps, userId: string, mediaKey: string): Promise<void> {
  const song = await deps.songsRepo.findByMediaKey(mediaKey)
  if (!song) return
  const liked = await deps.songListsRepo.likedSongs(userId)
  await deps.songListsRepo.remove(liked.id, song.id)
}

export async function songItem(
  deps: ShelfDeps,
  track: Pick<MusicFavoriteTrackInput, 'mediaKey'> & Partial<MusicFavoriteTrackInput>,
): Promise<string> {
  const known = await deps.songsRepo.findByMediaKey(track.mediaKey)
  if (known) return known.id
  if (track.provider && track.provider !== 'musicbrainz' && track.externalId && track.title) {
    const [itemId] = await deps.songsRepo.record([
      songInput({
        provider: track.provider,
        externalId: track.externalId,
        title: track.title,
        artists: track.artists ?? [],
        release: track.release
          ? { ...track.release, discNumber: track.release.discNumber, trackNumber: track.release.trackNumber }
          : null,
        coverUrl: track.coverUrl ?? null,
        durationMs: track.durationMs ?? null,
      }),
    ])
    return itemId as string
  }
  return deps.mediaKinds.music.library.itemOf(deps, track.mediaKey)
}
