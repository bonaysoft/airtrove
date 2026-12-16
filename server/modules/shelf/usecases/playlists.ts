import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { imageUrl, type SongRecord } from '@server/modules/library'
import { defineEvent } from '@server/modules/platform'
import type { PlaylistDetails, PlaylistEntry, PlaylistMedia, PlaylistSummary, PlaylistTitle } from '@shared/types/shelf'
import { AUDIO_ITEM_TYPES, moveEntry } from '../domain/collections'
import { TICKS_PER_SECOND } from '../domain/play-state'
import type { PlaylistEntryRecord, PlaylistFilter, PlaylistRecord } from '../ports'
import type { ShelfDeps } from './deps'
import { refreshPlaylistCover } from './playlist-cover'
import { songTrack } from './songs'

type StoredPlaylist = PlaylistRecord & { entries: PlaylistEntryRecord[] }

export const playlistRemoved = defineEvent<{ listId: string; userId: string }>('playlist.removed')

export async function listPlaylists(
  deps: ShelfDeps,
  userId: string,
  filter: PlaylistFilter,
  window: PageWindow,
): Promise<PageOf<PlaylistSummary>> {
  const playlists = await deps.playlistsRepo.listVisible(userId, filter, window)
  return { items: playlists.items.map(summary), total: playlists.total }
}

export async function getPlaylist(deps: ShelfDeps, userId: string, id: string): Promise<PlaylistDetails> {
  return (await readPlaylist(deps, userId, id)).playlist
}

export async function readPlaylist(
  deps: ShelfDeps,
  userId: string,
  id: string,
): Promise<{ playlist: PlaylistDetails; songs: ReadonlyMap<string, SongRecord> }> {
  return detailsOf(deps, await visiblePlaylist(deps, userId, id))
}

export async function createPlaylist(
  deps: ShelfDeps,
  userId: string,
  input: { name: string; titles: PlaylistTitle[] },
): Promise<PlaylistDetails> {
  const itemIds = await titleItems(deps, input.titles)
  const created = await deps.playlistsRepo.create({ ownerUserId: userId, name: input.name, itemIds })
  await refreshPlaylistCover(deps, created.id)
  return getPlaylist(deps, userId, created.id)
}

export async function deletePlaylist(deps: ShelfDeps, userId: string, id: string): Promise<void> {
  await visiblePlaylist(deps, userId, id)
  await deps.playlistsRepo.delete(id)
  await deps.events.publish(playlistRemoved({ listId: id, userId }))
}

export async function addPlaylistTitles(
  deps: ShelfDeps,
  userId: string,
  id: string,
  titles: PlaylistTitle[],
): Promise<{ playlist: PlaylistDetails; added: PlaylistEntry[] }> {
  const before = new Set((await visiblePlaylist(deps, userId, id)).entries.map((entry) => entry.entryId))
  await deps.playlistsRepo.append(id, await titleItems(deps, titles))
  await refreshPlaylistCover(deps, id)
  const playlist = await getPlaylist(deps, userId, id)
  return { playlist, added: playlist.entries.filter((entry) => !before.has(entry.entryId)) }
}

export async function getPlaylistEntry(
  deps: ShelfDeps,
  userId: string,
  id: string,
  entryId: string,
): Promise<PlaylistEntry> {
  const entry = (await getPlaylist(deps, userId, id)).entries.find((item) => item.entryId === entryId)
  if (!entry) throw new ResourceNotFoundError('Playlist entry not found.')
  return entry
}

export async function removePlaylistEntry(deps: ShelfDeps, userId: string, id: string, entryId: string): Promise<void> {
  await visiblePlaylist(deps, userId, id)
  if (!(await deps.playlistsRepo.removeEntry(id, entryId))) throw new ResourceNotFoundError('Playlist entry not found.')
  await refreshPlaylistCover(deps, id)
}

export async function movePlaylistEntry(
  deps: ShelfDeps,
  userId: string,
  id: string,
  entryId: string,
  index: number,
): Promise<PlaylistDetails> {
  const playlist = await visiblePlaylist(deps, userId, id)
  const order = playlist.entries.map((entry) => entry.entryId)
  const from = order.indexOf(entryId)
  if (from < 0) throw new ResourceNotFoundError('Playlist entry not found.')
  await deps.playlistsRepo.reorder(id, moveEntry(order, from, index))
  await refreshPlaylistCover(deps, id)
  return getPlaylist(deps, userId, id)
}

async function visiblePlaylist(deps: ShelfDeps, userId: string, id: string): Promise<StoredPlaylist> {
  const playlist = await deps.playlistsRepo.get(id)
  if (!playlist || (playlist.ownerUserId !== null && playlist.ownerUserId !== userId)) {
    throw new ResourceNotFoundError('Playlist not found.')
  }
  return playlist
}

async function titleItems(deps: ShelfDeps, titles: PlaylistTitle[]): Promise<string[]> {
  const itemIds: string[] = []
  for (const title of titles) {
    const found = await deps.playlistsRepo.findTitleItems(title)
    if (found.length === 0) throw new ResourceConflictError('The library does not hold this title.')
    itemIds.push(...found)
  }
  return itemIds
}

const AUDIO_TYPES: ReadonlySet<string> = new Set(AUDIO_ITEM_TYPES)

function media(playlist: StoredPlaylist): PlaylistMedia {
  return playlist.entries.some((entry) => AUDIO_TYPES.has(entry.item.type)) ? 'music' : 'video'
}

function summary(playlist: StoredPlaylist): PlaylistSummary {
  const audio = playlist.entries.filter((entry) => AUDIO_TYPES.has(entry.item.type))
  return {
    id: playlist.id,
    name: playlist.name,
    media: media(playlist),
    videoCount: playlist.entries.length - audio.length,
    audioCount: audio.length,
    covers: playlist.coverUrl
      ? [playlist.coverUrl]
      : playlist.entries.slice(0, 4).flatMap((entry) => {
          const url = imageUrl(entry.item.backdropPath ?? entry.item.posterPath, 'w780')
          return url ? [url] : []
        }),
    createdAt: new Date(playlist.createdAt).toISOString(),
    updatedAt: new Date(playlist.updatedAt).toISOString(),
  }
}

async function detailsOf(
  deps: ShelfDeps,
  playlist: StoredPlaylist,
): Promise<{ playlist: PlaylistDetails; songs: ReadonlyMap<string, SongRecord> }> {
  const songs =
    media(playlist) === 'music'
      ? new Map((await deps.playlistsRepo.songs(playlist.id)).map((entry) => [entry.entryId, entry.song]))
      : new Map<string, SongRecord>()
  const entries = playlist.entries.map((entry): PlaylistEntry => {
    const song = songs.get(entry.entryId)
    if (song) return { entryId: entry.entryId, kind: 'track', ...songTrack(song) }
    const video = videoEntry(entry)
    return video ?? { entryId: entry.entryId, kind: 'other' as const, title: entry.item.title }
  })
  const duration = entries.flatMap((entry) =>
    entry.kind === 'other' || entry.durationSeconds === null ? [] : [entry.durationSeconds],
  )
  return {
    playlist: {
      ...summary(playlist),
      entries,
      durationSeconds: duration.length > 0 ? duration.reduce((total, seconds) => total + seconds, 0) : null,
    },
    songs,
  }
}

function videoEntry({ entryId, item }: PlaylistEntryRecord): PlaylistEntry | null {
  if (item.tmdbId === null) return null
  if (item.type === 'Movie') {
    return {
      entryId,
      kind: 'movie',
      tmdbId: item.tmdbId,
      seasonNumber: null,
      episodeNumber: null,
      title: item.title,
      episodeTitle: null,
      releaseYear: item.year ? String(item.year) : null,
      overview: item.overview,
      rating: item.rating ? Math.round(item.rating * 10) / 10 : null,
      posterUrl: imageUrl(item.posterPath, 'w185'),
      backdropUrl: imageUrl(item.backdropPath, 'w780'),
      durationSeconds: item.runtimeTicks ? Math.round(item.runtimeTicks / TICKS_PER_SECOND) : null,
    }
  }
  if (item.type !== 'Episode') return null
  return {
    entryId,
    kind: 'episode',
    tmdbId: item.tmdbId,
    seasonNumber: item.seasonNumber,
    episodeNumber: item.episodeNumber,
    title: item.title,
    episodeTitle: item.episodeTitle,
    releaseYear: item.year ? String(item.year) : null,
    overview: item.overview,
    rating: item.rating ? Math.round(item.rating * 10) / 10 : null,
    posterUrl: imageUrl(item.posterPath, 'w185'),
    backdropUrl: imageUrl(item.backdropPath, 'w780'),
    durationSeconds: item.runtimeTicks ? Math.round(item.runtimeTicks / TICKS_PER_SECOND) : null,
  }
}
