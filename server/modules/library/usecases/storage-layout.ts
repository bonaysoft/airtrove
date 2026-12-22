import { type AbsoluteEpisodeName, readAbsoluteEpisodeName } from '@server/kernel/domain/media-file'
import { releaseSeasons } from '@shared/release-season'
import type { StorageScanFileGuess } from '@shared/types/library'
import type { ResolvedStorageDirectories, StorageDirectories } from '@shared/types/storage'
import {
  audiobookGroupKey,
  type Guess,
  normalizeMatchName,
  parseAudioPath,
  parseVideoPath,
  readAlbumGuess,
  readBookGuess,
} from '@tftt/airfin-core'
import { isBookChapter } from '../domain/book-file'
import { nearestNonSeasonFolder, readNamedTitle, videoScanPath } from '../domain/scan-path'

export type PathGuess = StorageScanFileGuess & Omit<Guess, 'season' | 'episode'>

export interface TitledWork {
  title: string
  year: number | null
  tmdbId: number
}

export interface EpisodeNumber {
  seasonNumber: number
  episodeNumber: number
}

export interface AlbumTrackWork {
  artist: string
  album: string
  year: number | null
  discNumber: number | null
  trackNumber: number
  title: string
}

export interface TrackPosition {
  discNumber: number
  trackNumber: number
  title: string
}

export interface BookWork {
  author: string
  title: string
  year: number | null
}

export function filmPath(film: TitledWork, extension: string, directories: ResolvedStorageDirectories): string {
  const name = titleWithYear(film.title, film.year)
  return `${shelfPath(directories.movie, 'Movies')}/${name} [tmdbid-${film.tmdbId}]/${name}.${extension}`
}

export function filmPartPath(
  film: TitledWork,
  part: number,
  extension: string,
  directories: ResolvedStorageDirectories,
): string {
  const name = titleWithYear(film.title, film.year)
  return `${shelfPath(directories.movie, 'Movies')}/${name} [tmdbid-${film.tmdbId}]/${name} - pt${part}.${extension}`
}

export function episodePath(
  series: TitledWork,
  episode: EpisodeNumber,
  extension: string,
  directories: ResolvedStorageDirectories,
): string {
  const name = titleWithYear(series.title, series.year)
  const code = `S${pad(episode.seasonNumber)}E${pad(episode.episodeNumber)}`
  return `${seriesFolder(series, directories)}/${seasonFolder(episode.seasonNumber)}/${name} - ${code}.${extension}`
}

export function seriesFilePath(
  series: TitledWork,
  seasonNumber: number | null,
  fileName: string,
  extension: string,
  directories: ResolvedStorageDirectories,
): string {
  const file = segment(fileName) || `episode.${extension}`
  const show = seriesFolder(series, directories)
  return seasonNumber === null ? `${show}/${file}` : `${show}/${seasonFolder(seasonNumber)}/${file}`
}

export function readVideoPath(
  path: string,
  root: string,
  directories: StorageDirectories | null | undefined,
  hint: 'movies' | 'tvshows',
): PathGuess {
  const relative = videoScanPath(path, root, directories)
  const absolute = readAbsoluteVideoName(relative)
  const parsed = parseVideoPath(absolute ? withoutResolution(relative) : relative, hint)
  if (parsed.mediaType === 'movie') {
    if (hint === 'tvshows' && absolute) return absoluteEpisodeGuess(relative, absolute)
    return { title: parsed.title, creator: null, year: parsed.year ?? null, seasonNumber: null, episodeNumber: null }
  }
  return {
    title: parsed.seriesTitle,
    creator: null,
    year: parsed.seriesYear ?? null,
    seasonNumber: parsed.seasonNumber,
    episodeNumber: parsed.episodeNumber,
  }
}

const FOLLOWING_YEAR =
  /^\s*(?:\(\s*(?:19|20)\d{2}\s*\)|\[\s*(?:19|20)\d{2}\s*\]|\{\s*(?:19|20)\d{2}\s*\}|（\s*(?:19|20)\d{2}\s*）|【\s*(?:19|20)\d{2}\s*】)/u
const RESOLUTION = /\b\d{3,4}x\d{3,4}\b/gi

function readAbsoluteVideoName(path: string): AbsoluteEpisodeName | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const absolute = readAbsoluteEpisodeName(name)
  if (!absolute) return null
  if (absolute.number >= 1900 && absolute.number <= 2099) return null
  if (FOLLOWING_YEAR.test(absolute.after)) return null
  if (releaseSeasons(absolute.before).length > 0) return null
  return absolute
}

function withoutResolution(path: string): string {
  const slash = path.lastIndexOf('/')
  const name = path.slice(slash + 1).replace(RESOLUTION, ' ')
  return slash >= 0 ? `${path.slice(0, slash + 1)}${name}` : name
}

function absoluteEpisodeGuess(path: string, absolute: AbsoluteEpisodeName): PathGuess {
  const named = readAbsoluteTitle(absolute.before)
  const folderName = nearestNonSeasonFolder(path)
  const folder = folderName ? readAbsoluteTitle(folderName) : null
  let title = named.title
  let year = named.year
  if (!title && folder) {
    title = folder.title
    year = folder.year
  }
  if (title && year === null && folder && normalizeMatchName(folder.title) === normalizeMatchName(title)) {
    year = folder.year
  }
  return { title, creator: null, year, seasonNumber: null, episodeNumber: absolute.number }
}

function readAbsoluteTitle(name: string): { title: string; year: number | null } {
  const named = readNamedTitle(name.replace(/\./gu, ' '))
  if (named.year === null) return named
  const title = named.title
    .replace(new RegExp(`(?:^|\\s)${named.year}(?=$|\\s)`, 'u'), ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/gu, '')
  return { title, year: named.year }
}

export function albumTrackPath(
  track: AlbumTrackWork,
  extension: string,
  directories: ResolvedStorageDirectories,
): string {
  const disc = track.discNumber === null ? '' : `CD ${track.discNumber}/`
  const album = `${directories.music}/${segment(track.artist)}/${dated(track.album, track.year)}`
  return `${album}/${disc}${pad(track.trackNumber)} - ${segment(track.title)}.${extension}`
}

export function readAlbumPath(path: string, root: string, directories?: StorageDirectories | null): PathGuess {
  return pathGuess(readAlbumGuess(path, root, directories))
}

export function readAlbumTrackPosition(path: string): TrackPosition | null {
  const parsed = parseAudioPath(path)
  if (!parsed?.trackNumber) return null
  return { discNumber: parsed.discNumber ?? 1, trackNumber: parsed.trackNumber, title: parsed.title }
}

export function readsBackAsAlbumTrack(
  path: string,
  track: AlbumTrackWork,
  directories: ResolvedStorageDirectories,
): boolean {
  const position = readAlbumTrackPosition(path)
  return (
    position?.trackNumber === track.trackNumber &&
    position.discNumber === (track.discNumber ?? 1) &&
    sameName(position.title, track.title) &&
    readsBackAs(readAlbumPath(path, '', directories), track.album, track.artist, track.year)
  )
}

export function ebookPath(book: BookWork, extension: string, directories: ResolvedStorageDirectories): string {
  const author = segment(book.author)
  return `${directories.ebook}/${author}/${dated(book.title, book.year, ` - ${author}`)}.${extension}`
}

export function audiobookPath(book: BookWork, extension: string, directories: ResolvedStorageDirectories): string {
  return `${audiobookFolder(book, directories)}.${extension}`
}

export function audiobookChapterPath(
  book: BookWork,
  chapter: number,
  extension: string,
  directories: ResolvedStorageDirectories,
): string {
  return `${audiobookFolder(book, directories)}/Chapter ${pad(chapter)}.${extension}`
}

export function readBookPath(path: string, root: string, directories?: StorageDirectories | null): PathGuess {
  return pathGuess(readBookGuess(path, root, directories))
}

export function audiobookChapterGroup(path: string, root: string, directories?: StorageDirectories | null) {
  return audiobookGroupKey(path, root, directories)
}

export function readsBackAsBook(
  path: string,
  book: BookWork,
  chapter: boolean,
  directories: ResolvedStorageDirectories,
): boolean {
  const grouped = Boolean(audiobookChapterGroup(path, '', directories))
  if (grouped !== chapter || (grouped && !isBookChapter(path))) return false
  return readsBackAs(readBookPath(path, '', directories), book.title, book.author, book.year)
}

export function folderFilePath(folder: string, relativePath: string, extension: string): string {
  const shelf = shelfPath(folder, '')
  const relative = shelfPath(relativePath, `download.${extension}`)
  return shelf ? `${shelf}/${relative}` : relative
}

function segment(value: string): string {
  return [...value]
    .filter((character) => character.charCodeAt(0) >= 32)
    .join('')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function shelfPath(path: string, fallback: string): string {
  return path.split('/').map(segment).filter(Boolean).join('/') || fallback
}

function titleWithYear(title: string, year: number | null): string {
  const name = segment(title) || 'Untitled'
  return year ? `${name} (${year})` : name
}

function seriesFolder(series: TitledWork, directories: ResolvedStorageDirectories): string {
  return `${shelfPath(directories.tv, 'Series')}/${titleWithYear(series.title, series.year)} [tmdbid-${series.tmdbId}]`
}

function seasonFolder(seasonNumber: number): string {
  return `Season ${pad(seasonNumber)}`
}

function audiobookFolder(book: BookWork, directories: ResolvedStorageDirectories): string {
  return `${directories.audiobook}/${segment(book.author)}/${dated(book.title, book.year)}`
}

function dated(title: string, year: number | null, suffix = ''): string {
  return segment(title) + suffix + (year ? ` (${year})` : '')
}

function readsBackAs(guess: PathGuess, title: string, creator: string, year: number | null): boolean {
  return sameName(guess.title, title) && sameName(guess.creator, creator) && guess.year === year
}

function sameName(actual: string | null | undefined, expected: string): boolean {
  const name = actual ? normalizeMatchName(actual) : ''
  return Boolean(name) && name === normalizeMatchName(expected)
}

function pathGuess({ season, episode, ...guess }: Guess): PathGuess {
  return {
    ...guess,
    creator: guess.creator ?? null,
    year: guess.year ?? null,
    seasonNumber: season ?? null,
    episodeNumber: episode ?? null,
  }
}
