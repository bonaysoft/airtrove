import { ResourceNotFoundError } from '@server/kernel/errors'
import { type PageQuery, pageWindow } from '@server/kernel/http'
import { artworkAtSize } from '@server/modules/metadata'
import { type ArchivedFileStream, openArchivedFile } from '@server/modules/storage'
import type {
  LibraryAlbum,
  LibraryAlbumDetails,
  LibraryArtist,
  LibraryTrack,
  MusicLibraryAlbumSort,
} from '@shared/types/library'
import { createGenreGroups } from '../domain/music-genres'
import type { MusicLibraryAlbumRecord, MusicLibraryTrackRow } from '../ports'
import type { LibraryDeps } from './deps'

export interface MusicLibraryLinks {
  trackStream(trackId: string): string
}

const CARD_ARTWORK_SIZE = 400

function cardCoverUrl(url: string | null): string | null {
  return url ? artworkAtSize(url, CARD_ARTWORK_SIZE) : null
}

export async function listLibraryAlbums(deps: LibraryDeps): Promise<LibraryAlbum[]> {
  return libraryAlbums(deps, await deps.musicLibraryRepo.listTracks())
}

export async function heldAlbumKeys(deps: LibraryDeps, albumKeys: readonly string[]): Promise<Set<string>> {
  if (albumKeys.length === 0) return new Set()
  return new Set(await deps.musicLibraryRepo.heldAlbumKeys(albumKeys))
}

export async function pageLibraryAlbums(
  deps: LibraryDeps,
  input: { genre?: string; sort: MusicLibraryAlbumSort; page: PageQuery },
): Promise<{ items: LibraryAlbum[]; total: number; genres: string[] }> {
  const [tags, graph] = await Promise.all([deps.musicLibraryRepo.albumGenres(), deps.musicGenreGraph()])
  const { group, matchingTags } = createGenreGroups(graph)
  const { rows, total } = await deps.musicLibraryRepo.pageAlbums({
    genreTags: input.genre ? matchingTags(tags, input.genre) : undefined,
    sort: input.sort,
    ...pageWindow(input.page),
  })
  return { items: groupAlbums(rows, group), total, genres: group(tags).sort((a, b) => a.localeCompare(b)) }
}

export async function pageLibraryTracks(
  deps: LibraryDeps,
  links: MusicLibraryLinks,
  input: { genre?: string; songKeys?: readonly string[]; page: PageQuery },
): Promise<{ items: LibraryTrack[]; total: number }> {
  const genreTags = input.genre
    ? createGenreGroups(await deps.musicGenreGraph()).matchingTags(
        await deps.musicLibraryRepo.albumGenres(),
        input.genre,
      )
    : undefined
  const { rows, total } = await deps.musicLibraryRepo.pageTracks({
    genreTags,
    songKeys: input.songKeys,
    ...pageWindow(input.page),
  })
  return { items: rows.map((row) => toTrack(row, links)), total }
}

export async function listLibraryArtists(deps: LibraryDeps): Promise<LibraryArtist[]> {
  const rows = await deps.musicLibraryRepo.listTracks()
  const portraits = new Map(rows.flatMap((row) => (row.album ? [[row.album.albumKey, row.album.artistImageUrl]] : [])))
  const artists = new Map<string, LibraryArtist>()
  for (const album of groupAlbums(rows)) {
    const id = album.artistKey ?? `name:${album.artist ?? ''}`
    const current = artists.get(id)
    if (current) {
      current.albumCount += 1
      current.trackCount += album.trackCount
      continue
    }
    artists.set(id, {
      artistKey: album.artistKey,
      name: album.artist ?? '',
      albumCount: 1,
      trackCount: album.trackCount,
      coverUrl: cardCoverUrl(portraits.get(album.mediaKey) ?? null),
    })
  }
  return [...artists.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function listArtistLibrary(
  deps: LibraryDeps,
  links: MusicLibraryLinks,
  artistKey: string,
): Promise<{ albums: LibraryAlbum[]; tracks: LibraryTrack[] }> {
  const rows = await deps.musicLibraryRepo.listTracks()
  const albums = await libraryAlbums(deps, rows)
  const mine = rows.filter((row) => row.album?.artistKey === artistKey)
  return { albums, tracks: mine.map((row) => toTrack(row, links)) }
}

export async function listLibraryTracks(
  deps: LibraryDeps,
  links: MusicLibraryLinks,
  songKey?: string,
): Promise<LibraryTrack[]> {
  const rows = await deps.musicLibraryRepo.listTracks(undefined, songKey)
  return rows.map((row) => toTrack(row, links))
}

export async function getLibraryAlbum(
  deps: LibraryDeps,
  albumKey: string,
  links: MusicLibraryLinks,
): Promise<LibraryAlbumDetails | null> {
  const rows = await deps.musicLibraryRepo.listTracks(albumKey)
  const [grouped] = await libraryAlbums(deps, rows)
  if (!grouped) return null
  return { album: grouped, tracks: rows.map((row) => toTrack(row, links)) }
}

export async function openLibraryTrack(
  deps: LibraryDeps,
  credentialsSecret: string,
  input: { trackId: string; range?: string; method: 'GET' | 'HEAD' },
): Promise<ArchivedFileStream> {
  const track = await deps.musicLibraryRepo.getFile(input.trackId)
  if (!track) throw new ResourceNotFoundError('Track not found.')
  return openArchivedFile(deps, credentialsSecret, {
    storageId: track.storageId,
    objectKey: track.objectKey,
    range: input.range,
    method: input.method,
  })
}

async function libraryAlbums(deps: LibraryDeps, rows: MusicLibraryTrackRow[]): Promise<LibraryAlbum[]> {
  if (!rows.some((row) => row.album?.genres.length)) return groupAlbums(rows)
  return groupAlbums(rows, createGenreGroups(await deps.musicGenreGraph()).group)
}

function groupAlbums(rows: MusicLibraryTrackRow[], group?: (tags: string[]) => string[]): LibraryAlbum[] {
  const albums = new Map<string, { album: MusicLibraryAlbumRecord; rows: MusicLibraryTrackRow[] }>()
  for (const row of rows) {
    if (!row.album) continue
    const entry = albums.get(row.album.itemId)
    if (entry) entry.rows.push(row)
    else albums.set(row.album.itemId, { album: row.album, rows: [row] })
  }
  return [...albums.values()].map(({ album, rows: files }) => ({
    mediaKey: album.albumKey,
    title: album.title,
    artist: album.artist,
    artistKey: album.artistKey,
    releaseYear: album.releaseYear,
    coverUrl: cardCoverUrl(album.coverUrl),
    genres: group ? group(album.genres) : album.genres,
    trackCount: files.length,
    listedTrackCount: album.tracks.length,
    durationMs: files.reduce((total, file) => total + (file.durationMs ?? 0), 0),
    formats: [...new Set(files.map((file) => file.format))],
    addedAt: new Date(Math.max(...files.map((file) => file.createdAt))).toISOString(),
  }))
}

function toTrack(row: MusicLibraryTrackRow, links: MusicLibraryLinks): LibraryTrack {
  const track = {
    id: row.id,
    discNumber: row.discNumber,
    trackNumber: row.trackNumber,
    title: row.title,
    durationMs: row.durationMs,
    format: row.format,
    bitDepth: row.bitDepth,
    sampleRateHz: row.sampleRateHz,
    sizeBytes: row.sizeBytes,
    addedAt: new Date(row.createdAt).toISOString(),
    streamUrl: links.trackStream(row.id),
  }
  if (!row.album) {
    return {
      ...track,
      songKey: row.songKey,
      albumKey: null,
      albumTitle: row.details.originalAlbum ?? null,
      artist: row.details.creators?.join(', ') || null,
      artistKey: null,
      coverUrl: cardCoverUrl(row.details.posterPath ?? null),
    }
  }
  return {
    ...track,
    songKey: row.songKey,
    albumKey: row.album.albumKey,
    albumTitle: row.album.title,
    artist: row.album.artist,
    artistKey: row.album.artistKey,
    coverUrl: cardCoverUrl(row.album.coverUrl),
  }
}
