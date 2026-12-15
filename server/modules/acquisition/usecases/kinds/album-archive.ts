import { NoArchivableFilesError } from '@server/kernel/errors'
import {
  type AlbumTrack,
  albumTrackPath,
  placeAudioFile,
  placeTaggedAudio,
  readsBackAsAlbumTrack,
} from '@server/modules/library'
import { namesWantedPerformance } from '@shared/indexer-search'
import type { LeftOutReason } from '@shared/types/acquisition'
import type { ResolvedStorageDirectories } from '@shared/types/storage'
import {
  type ArchiveCandidate,
  type ArchiveWork,
  containsPhrase,
  extensionOf,
  type FileTags,
  type Identified,
  nameKey,
} from '../archive'

export interface Album {
  title: string
  year: number | null
  titles: string[]
  creators: string[]
  releaseTitle: string
  artist: string
  tracks: AlbumTrack[]
  recordingKey: string | null
  sourceSong?: { title: string; artists: string[] }
}

export function albumWork(album: Album): ArchiveWork & Album {
  return {
    kind: 'album',
    ...album,
    accept: ['audio'],
    duplicates: 'refuse',
    identify(files, directories) {
      return files.map((file) => identifyTrack(file, album, directories))
    },
  }
}

const DURATION_TOLERANCE_MS = 10_000
const DURATION_TOLERANCE_SHARE = 0.05

function identifyTrack(file: ArchiveCandidate, album: Album, dirs: ResolvedStorageDirectories): Identified {
  const left = (reason: LeftOutReason) => ({ file, reason })
  const ext = extensionOf(file.path)
  if (ext === 'm4b') return left('wrong-format')
  const tags = albumTags(file.tags)
  const found = tags ? trackByTags(tags, album) : trackByNames(file.path, album)
  if (typeof found === 'string') return left(found)
  const track = found
  if (farFromDuration(file.durationMs, track.durationMs)) return left('duration-mismatch')
  const names = [...album.titles, track.title]
  const named = tags ? [tags.title, tags.album] : [file.path]
  if (![...named, album.releaseTitle].every((text) => namesWantedPerformance(text, names, nameKey)))
    return left('performance-mismatch')
  if (!tags) {
    const folders = file.path.split('/').slice(0, -1)
    const discFolder = folders.at(-1)?.match(/^(?:disc|cd|disk)[\s._-]*(\d{1,2})\b/iu)
    if (discFolder) {
      if (Number(discFolder[1]) !== track.discNumber) return left('disc-mismatch')
      folders.pop()
    }
    if (!album.recordingKey && !identifiesAlbum(album, folders)) return left('folder-not-album')
  }
  const { discNumber, trackNumber } = track
  const multiDisc = album.tracks.some((t) => t.discNumber !== 1)
  const work = {
    artist: album.artist,
    album: album.title,
    year: album.year,
    discNumber: multiDisc ? discNumber : null,
    trackNumber,
    title: track.title,
  }
  const path = albumTrackPath(work, ext, dirs)
  if (!readsBackAsAlbumTrack(path, work, dirs)) throw new NoArchivableFilesError()
  return { file, path, position: `${discNumber}/${trackNumber}` }
}

type AlbumTags = FileTags & { album: string; title: string }

function albumTags(tags: FileTags | undefined): AlbumTags | null {
  return tags?.album && tags.title ? { ...tags, album: tags.album, title: tags.title } : null
}

function trackArtists(album: Album): string[] {
  const song = album.sourceSong
  return song ? [...album.creators, ...song.artists, song.artists.join(', ')] : album.creators
}

function recordingOf(album: Album): { key: string; title: string } | undefined {
  return album.recordingKey && album.sourceSong ? { key: album.recordingKey, title: album.sourceSong.title } : undefined
}

function trackByTags(tags: AlbumTags, album: Album): AlbumTrack | LeftOutReason {
  if (!album.recordingKey) {
    const artists = [tags.albumArtist, tags.artist].filter((name): name is string => Boolean(name))
    if (!hasAlbumTitle(album, tags.album) || !artists.some((name) => hasAlbumCreator(album, name)))
      return 'tags-not-album'
  }
  const track = placeTaggedAudio(tags, album.tracks, { artists: trackArtists(album), recording: recordingOf(album) })
  if (!track || (album.recordingKey && track.recordingKey !== album.recordingKey)) return 'no-track-match'
  return track
}

function trackByNames(path: string, album: Album): AlbumTrack | LeftOutReason {
  if (album.recordingKey && path !== album.releaseTitle) return 'no-track-match'
  const track = placeAudioFile(path, album.tracks, { artists: trackArtists(album), recording: recordingOf(album) })
  if (!track || (album.recordingKey && track.recordingKey !== album.recordingKey)) return 'no-track-match'
  return track
}

function farFromDuration(fileMs: number | undefined, trackMs: number | null): boolean {
  if (fileMs === undefined || trackMs === null) return false
  return Math.abs(fileMs - trackMs) > Math.max(DURATION_TOLERANCE_MS, trackMs * DURATION_TOLERANCE_SHARE)
}

function identifiesAlbum(album: Album, folders: string[]): boolean {
  const title = folders.at(-1)
  if (!title) return hasAlbumTitle(album, album.releaseTitle) && hasAlbumCreator(album, album.releaseTitle)
  if (!hasAlbumTitle(album, title)) return false
  if (hasAlbumCreator(album, title)) return true
  const outer = folders.at(-2)
  if (outer) {
    if (hasAlbumCreator(album, outer)) return true
    const grand = folders.at(-3)
    return Boolean(grand && hasAlbumTitle(album, outer) && hasAlbumCreator(album, grand))
  }
  return (
    startsWithAlbumTitle(album, title) &&
    hasAlbumTitle(album, album.releaseTitle) &&
    hasAlbumCreator(album, album.releaseTitle)
  )
}

function hasAlbumTitle(album: Album, text: string): boolean {
  const haystack = nameKey(text)
  return album.titles.some((name) => containsPhrase(haystack, nameKey(name)))
}

function hasAlbumCreator(album: Album, text: string): boolean {
  const haystack = nameKey(text)
  return album.creators.some((creator) => containsPhrase(haystack, nameKey(creator)))
}

function startsWithAlbumTitle(album: Album, text: string): boolean {
  const haystack = nameKey(text).replace(/^\d{4} /u, '')
  return album.titles.some((name) => {
    const needle = nameKey(name)
    return Boolean(needle) && `${haystack} `.startsWith(`${needle} `)
  })
}
