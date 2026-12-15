import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { imageUrl, type SongInput, type SongRecord } from '@server/modules/library'
import type { FavoriteSong, MusicFavoriteTrackInput, PlaylistTrackEntry } from '@shared/types/shelf'
import type { ShelfDeps } from './deps'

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

export async function isSongKeptBy(
  deps: Pick<ShelfDeps, 'memberStateRepo' | 'playlistsRepo'>,
  userId: string,
  itemId: string,
): Promise<boolean> {
  const mark = (await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)
  return Boolean(mark?.favoritedAt) || deps.playlistsRepo.holdsSong(userId, itemId)
}

export async function listFavoriteSongs(
  deps: ShelfDeps,
  userId: string,
  window: PageWindow | null,
): Promise<PageOf<FavoriteSong>> {
  const { rows, total } = await deps.memberStateRepo.favoriteSongs(userId, window)
  const songs = new Map((await deps.songsRepo.list(rows.map((row) => row.itemId))).map((song) => [song.id, song]))
  const items = rows.flatMap(({ itemId, favoritedAt }) => {
    const song = songs.get(itemId)
    return song ? [{ ...songTrack(song), favoritedAt: new Date(favoritedAt).toISOString() }] : []
  })
  return { items, total }
}

export async function setFavoriteSong(deps: ShelfDeps, userId: string, track: MusicFavoriteTrackInput): Promise<void> {
  const itemId = await songItem(deps, track)
  if ((await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)?.favoritedAt) return
  const now = Date.now()
  await deps.memberStateRepo.setFavorite(userId, itemId, now, now)
}

export async function removeFavoriteSong(deps: ShelfDeps, userId: string, mediaKey: string): Promise<void> {
  const song = await deps.songsRepo.findByMediaKey(mediaKey)
  if (song) await deps.memberStateRepo.setFavorite(userId, song.id, null, Date.now())
}

export function songTrack(song: SongRecord): Omit<PlaylistTrackEntry, 'entryId' | 'kind'> {
  return {
    mediaKey: song.mediaKey,
    title: song.title,
    artists: song.artists,
    album: song.album ? { mediaKey: song.musicbrainz.albumKey, title: song.album.title } : null,
    coverUrl: imageUrl(song.coverUrl, 'w500'),
    durationSeconds: song.durationMs === null ? null : Math.round(song.durationMs / 1000),
    held: song.held,
    musicbrainz: song.musicbrainz.status,
  }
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
