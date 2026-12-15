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
  songKey: string | null
  sourceSong?: { title: string; artists: string[] }
  sourceTrack?: AlbumTrack
}

export function albumWork(album: Album): ArchiveWork & Album {
  const { sourceTrack } = album
  return {
    kind: 'album',
    ...album,
    accept: ['audio'],
    duplicates: 'leave-out-all',
    identify(files, directories) {
      if (sourceTrack && files.length > 1) return files.map((file) => ({ file, reason: 'duplicate-position' }))
      return yieldToFilesNumberedForTheTrack(files.map((file) => identifyTrack(file, album, directories, sourceTrack)))
    },
  }
}

type Placed = Extract<Identified, { path: string }>

function yieldToFilesNumberedForTheTrack(results: Identified[]): Identified[] {
  const claimants = new Map<string, Placed[]>()
  for (const result of results) {
    if ('position' in result) claimants.set(result.position, [...(claimants.get(result.position) ?? []), result])
  }
  return results.map((result) => {
    if (!('position' in result) || !numberedElsewhere(result)) return result
    const rivals = claimants.get(result.position) ?? []
    return rivals.some((rival) => !numberedElsewhere(rival))
      ? { file: result.file, reason: 'duplicate-position' }
      : result
  })
}

function numberedElsewhere({ file, position }: Placed): boolean {
  const trackNumber = file.tags?.trackNumber
  if (trackNumber === undefined) return false
  const disc = file.tags?.discNumber ?? Number(position.slice(0, position.indexOf('/')))
  return `${disc}/${trackNumber}` !== position
}

const DURATION_TOLERANCE_MS = 10_000
const DURATION_TOLERANCE_SHARE = 0.05

function identifyTrack(
  file: ArchiveCandidate,
  album: Album,
  dirs: ResolvedStorageDirectories,
  sourceTrack?: AlbumTrack,
): Identified {
  const left = (reason: LeftOutReason) => ({ file, reason })
  const ext = extensionOf(file.path)
  if (ext === 'm4b') return left('wrong-format')
  const track = sourceTrack ?? findTrack(file, album)
  if (typeof track === 'string') return left(track)
  if (farFromDuration(file.durationMs, track.durationMs)) return left('duration-mismatch')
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

function findTrack(file: ArchiveCandidate, album: Album): AlbumTrack | LeftOutReason {
  const tags = albumTags(file.tags)
  const byTags = tags ? trackByTags(tags, album) : null
  if (byTags === null) return trackByNames(file, album)
  if (typeof byTags !== 'string' || byTags === 'performance-mismatch') return byTags
  const byNames = trackByNames(file, album)
  return byNames === 'no-track-match' ? byTags : byNames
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
  return album.songKey && album.sourceSong ? { key: album.songKey, title: album.sourceSong.title } : undefined
}

function trackByTags(tags: AlbumTags, album: Album): AlbumTrack | LeftOutReason {
  if (!album.songKey && !tagsNameAlbum(tags, album)) return 'tags-not-album'
  const track = placeTaggedAudio(tags, album.tracks, { artists: trackArtists(album), recording: recordingOf(album) })
  if (!track || (album.songKey && track.songKey !== album.songKey)) return 'no-track-match'
  const names = [...album.titles, track.title]
  const named = [tags.title, tags.album, album.releaseTitle]
  if (!named.every((text) => namesWantedPerformance(text, names, nameKey))) return 'performance-mismatch'
  return track
}

function tagsNameAlbum(tags: AlbumTags, album: Album): boolean {
  if (!hasAlbumTitle(album, tags.album)) return false
  if (album.creators.every(isCompilationArtist)) return true
  const artists = [tags.albumArtist, tags.artist].filter((name): name is string => Boolean(name))
  return artists.some((name) => hasAlbumCreator(album, name))
}

function isCompilationArtist(name: string): boolean {
  return COMPILATION_ARTISTS.has(nameKey(name))
}

const COMPILATION_ARTISTS = new Set(['various artists', 'various', 'va', 'v a', '群星', '合辑'].map(nameKey))

function trackByNames(file: ArchiveCandidate, album: Album): AlbumTrack | LeftOutReason {
  if (album.songKey && file.path !== album.releaseTitle) return 'no-track-match'
  const track = placeAudioFile(file.path, album.tracks, { artists: trackArtists(album), recording: recordingOf(album) })
  if (!track || (album.songKey && track.songKey !== album.songKey)) return 'no-track-match'
  const names = [...album.titles, track.title]
  if (![file.path, album.releaseTitle].every((text) => namesWantedPerformance(text, names, nameKey)))
    return 'performance-mismatch'
  const folders = file.path.split('/').slice(0, -1)
  for (let name = folders.at(-1); name !== undefined; name = folders.at(-1)) {
    const disc = discOfFolder(name)
    if (disc !== null && disc !== track.discNumber) return 'disc-mismatch'
    if (disc === null && !isFormatFolder(name)) break
    folders.pop()
  }
  if (!album.songKey && !identifiesAlbum(album, folders)) return 'folder-not-album'
  return track
}

const ROMAN_DISCS = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv']

function discOfFolder(name: string): number | null {
  const number = name.match(/^(?:disc|cd|disk)[\s._-]*(\d{1,2}|[ivx]+)\b/iu)?.[1]?.toLowerCase()
  if (number === undefined) return null
  if (/^\d+$/u.test(number)) return Number(number)
  const roman = ROMAN_DISCS.indexOf(number)
  return roman === -1 ? null : roman + 1
}

const FORMAT_TOKEN =
  /^(?:flac|alac|ape|wv|wav|aiff|dsd|dsf|mp3|aac|m4a|ogg|opus|lossless|hires|v0|v2|cbr|vbr|kbps|bits?|khz|(?:128|160|192|224|256|320)(?:k|kbps)?|(?:16|24|32)(?:bits?)?|(?:44\.1|48|88\.2|96|176\.4|192)(?:k|khz)?)$/u

function isFormatFolder(name: string): boolean {
  const tokens = name
    .toLowerCase()
    .replace(/hi[\s_-]?res/gu, 'hires')
    .split(/[\s_,+()[\]-]+/u)
    .filter(Boolean)
  return tokens.length > 0 && tokens.every((token) => FORMAT_TOKEN.test(token))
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
