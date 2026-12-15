import { NoArchivableFilesError } from '@server/kernel/errors'
import { type AlbumTrack, albumTrackPath, placeAudioFile, readsBackAsAlbumTrack } from '@server/modules/library'
import { namesWantedPerformance } from '@shared/indexer-search'
import type { LeftOutReason } from '@shared/types/acquisition'
import type { ResolvedStorageDirectories } from '@shared/types/storage'
import { type ArchiveCandidate, type ArchiveWork, extensionOf, type Identified, nameKey } from '../archive'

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

function identifyTrack(file: ArchiveCandidate, album: Album, dirs: ResolvedStorageDirectories): Identified {
  const left = (reason: LeftOutReason) => ({ file, reason })
  const source = file.path
  const ext = extensionOf(source)
  if (ext === 'm4b') return left('wrong-format')
  if (album.recordingKey && source !== album.releaseTitle) return left('no-track-match')
  const song = album.sourceSong
  const track = placeAudioFile(source, album.tracks, {
    artists: song ? [...album.creators, ...song.artists, song.artists.join(', ')] : album.creators,
    recording: album.recordingKey && song ? { key: album.recordingKey, title: song.title } : undefined,
  })
  if (!track || (album.recordingKey && track.recordingKey !== album.recordingKey)) return left('no-track-match')
  const names = [...album.titles, track.title]
  if (!namesWantedPerformance(source, names, nameKey) || !namesWantedPerformance(album.releaseTitle, names, nameKey))
    return left('performance-mismatch')
  const folders = source.split('/').slice(0, -1)
  const discFolder = folders.at(-1)?.match(/^(?:disc|cd|disk)[\s._-]*(\d{1,2})\b/iu)
  if (discFolder) {
    if (Number(discFolder[1]) !== track.discNumber) return left('disc-mismatch')
    folders.pop()
  }
  if (!album.recordingKey && !identifiesAlbum(album, folders)) return left('folder-not-album')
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

function containsPhrase(haystack: string, needle: string): boolean {
  if (!needle) return false
  if (/[一-鿿]/u.test(needle)) return haystack.includes(needle)
  return ` ${haystack} `.includes(` ${needle} `)
}
