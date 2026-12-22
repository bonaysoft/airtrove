import { releaseSeasons } from '@shared/release-season'
import type { StorageDirectories } from '@shared/types/storage'

export function pathBelow(path: string, root: string): string {
  const parts = segments(path)
  const top = segments(root)
  const inside = parts.length > top.length && top.every((part, index) => parts[index] === part)
  return (inside ? parts.slice(top.length) : parts).join('/')
}

export function isInsideDirectory(folders: readonly string[], directory: string | undefined): boolean {
  if (!directory) return false
  const target = segments(directory)
  if (target.length === 0 || folders.length < target.length) return false
  return target.every((part, index) => folders[index]?.toLowerCase() === part.toLowerCase())
}

export function stripLeadingDirectory(folders: string[], candidates: ReadonlyArray<string | undefined>): boolean {
  const ordered = candidates
    .map((candidate) => (candidate ? segments(candidate) : []))
    .filter((parts) => parts.length > 0)
    .sort((a, b) => b.length - a.length)
  for (const target of ordered) {
    if (
      folders.length >= target.length &&
      target.every((part, i) => folders[i]?.toLowerCase() === part.toLowerCase())
    ) {
      folders.splice(0, target.length)
      return true
    }
  }
  return false
}

const VIDEO_SHELF_FOLDER = /^(?:movies?|films?|series|shows?|tv|tv\s*shows?|电影|剧集)$/iu

export function videoScanPath(path: string, root: string, directories?: StorageDirectories | null): string {
  const parts = segments(pathBelow(path, root))
  if (parts.length > 1) {
    const folders = parts.slice(0, -1)
    const stripped = stripLeadingDirectory(folders, [directories?.movie, directories?.tv])
    if (stripped) return [...folders, parts[parts.length - 1]].join('/')
    if (VIDEO_SHELF_FOLDER.test(String(parts[0]))) parts.shift()
  }
  return parts.join('/')
}

export function foldersBelow(path: string, root: string): string[] {
  const folders = segments(path).slice(0, -1)
  const top = segments(root)
  const inside = top.every((part, index) => folders[index] === part)
  return inside ? folders.slice(top.length) : folders
}

export function folderOf(path: string): string {
  return segments(path).slice(0, -1).join('/')
}

export function fileNameOf(path: string): string {
  return segments(path).at(-1) ?? path
}

export function stemOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

const YEAR = /(?:^|[\s([{._-])((?:19|20)\d{2})(?=$|[\s)\]}._-])/u
const BRACKETED = /\[[^\]]*\]|\{[^}]*\}|【[^】]*】/gu
const PARENTHESIZED = /\(([^)]*)\)|（([^）]*)）/gu
const RELEASE_NOTE =
  /\b(?:flac|mp3|aac|alac|ape|wav|dsd|dsf|m4a|ogg|opus|web|cd|sacd|vinyl|lp|hi-?res|lossless|\d{2,3}\s*kbps|\d{2}\s*-?\s*bits?|\d{2,3}(?:\.\d)?\s*khz|v0|v2|320|z-lib(?:\.org)?|epub|pdf|mobi|azw3)\b/iu

export function readNamedTitle(name: string): { title: string; year: number | null } {
  const year = name.match(YEAR)
  const title = name
    .replace(BRACKETED, ' ')
    .replace(PARENTHESIZED, (whole, inner: string | undefined, wide: string | undefined) => {
      const text = (inner ?? wide ?? '').trim()
      return /^(?:(?:1[0-9]|20)\d{2})$/u.test(text) || RELEASE_NOTE.test(text) ? ' ' : whole
    })
    .replace(/_/gu, ' ')
    .replace(/^\s*(?:19|20)\d{2}\s*[-.]\s+/u, ' ')
    .replace(/\s+[-.]\s*(?:19|20)\d{2}\s*$/u, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/gu, '')
  return { title, year: year ? Number(year[1]) : null }
}

const SEASON_FOLDER = /^(?:season|s|第)\s*0*(\d+)\s*(?:季)?$/i
const SEASON_WORD = /\bseasons?\b|季/iu

export function seasonFolderNumber(name: string): number | null {
  const trimmed = name.trim()
  if (/^specials$/i.test(trimmed)) return 0
  const match = trimmed.match(SEASON_FOLDER)
  return match?.[1] ? Number(match[1]) : null
}

function seasonFolderSeasons(name: string): number[] | null {
  const trimmed = name.trim()
  const bare = seasonFolderNumber(trimmed)
  if (bare !== null) return [bare]
  const seasons = releaseSeasons(trimmed)
  if (seasons.length > 0) return seasons
  return SEASON_WORD.test(trimmed) ? [] : null
}

export function seasonFoldersOf(path: string): Array<number[] | null> {
  return segments(path)
    .slice(0, -1)
    .map((name) => seasonFolderSeasons(name))
}

export function nearestNonSeasonFolder(path: string): string | null {
  const folders = segments(path).slice(0, -1)
  for (let index = folders.length - 1; index >= 0; index -= 1) {
    const folder = folders[index]!
    if (seasonFolderSeasons(folder) === null) return folder
  }
  return null
}

function segments(path: string): string[] {
  return path.replaceAll('\\', '/').split('/').filter(Boolean)
}
