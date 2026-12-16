import type { MediaKind } from './types/common'
import {
  type ResolvedStorageDirectories,
  STORAGE_DIRECTORY_KEYS,
  type StorageDirectories,
  type StorageDirectoryKey,
} from './types/storage'

const categoryPrefix = 'media:'
const legacyCategoryPrefix = 'zme:'
export function toDownloadCategory(kind: MediaKind) {
  return `${categoryPrefix}${kind === 'tv' ? 'series' : kind}`
}

export function normalizeDownloadCategory(category: string | undefined) {
  if (category === 'movie' || category === 'tv') return toDownloadCategory(category)
  return withCurrentPrefix(category)
}

function withCurrentPrefix<T extends string | null | undefined>(category: T): T | string {
  if (!category?.startsWith(legacyCategoryPrefix)) return category
  return `${categoryPrefix}${category.slice(legacyCategoryPrefix.length)}`
}

export function parseDownloadCategory(category: string | null | undefined): MediaKind | null {
  const normalized = withCurrentPrefix(category)
  if (!normalized?.startsWith(categoryPrefix)) return null
  const kind = normalized.slice(categoryPrefix.length)
  if (kind === 'series') return 'tv'
  return kind === 'movie' || kind === 'tv' ? kind : null
}

export type DownloadResourceType = StorageDirectoryKey

export const DEFAULT_STORAGE_DIRECTORIES: Readonly<ResolvedStorageDirectories> = {
  movie: 'Movies',
  tv: 'Series',
  music: 'Music',
  ebook: 'Ebooks',
  audiobook: 'Audiobooks',
}

export function resolveStorageDirectories(directories?: StorageDirectories | null): ResolvedStorageDirectories {
  return {
    movie: directories?.movie || DEFAULT_STORAGE_DIRECTORIES.movie,
    tv: directories?.tv || DEFAULT_STORAGE_DIRECTORIES.tv,
    music: directories?.music || DEFAULT_STORAGE_DIRECTORIES.music,
    ebook: directories?.ebook || DEFAULT_STORAGE_DIRECTORIES.ebook,
    audiobook: directories?.audiobook || DEFAULT_STORAGE_DIRECTORIES.audiobook,
  }
}

export function normalizeStorageDirectory(value: string): string | null {
  const trimmed = value.trim().replace(/^\/+|\/+$/gu, '')
  if (!trimmed) return ''
  return isValidDownloadSubdirectory(trimmed) ? trimmed : null
}

export function hasConflictingAudioDirectories(directories?: StorageDirectories | null): boolean {
  const resolved = resolveStorageDirectories(directories)
  return resolved.music.toLowerCase() === resolved.audiobook.toLowerCase()
}

export function parseDownloadResourceType(category: string | null | undefined): DownloadResourceType | null {
  const normalized = normalizeDownloadCategory(category ?? undefined)
  if (!normalized?.startsWith(categoryPrefix)) return null

  const value = normalized.slice(categoryPrefix.length)
  if (value === 'series') return 'tv'
  if (STORAGE_DIRECTORY_KEYS.includes(value as StorageDirectoryKey)) {
    return value as DownloadResourceType
  }
  if (value === 'book:ebook') return 'ebook'
  if (value === 'book:audiobook') return 'audiobook'
  return null
}

export function getDownloadResourceDirectory(
  category: string | null | undefined,
  directories?: StorageDirectories | null,
): string | null {
  const resourceType = parseDownloadResourceType(category)
  return resourceType ? resolveStorageDirectories(directories)[resourceType] : null
}

export function isValidDownloadSubdirectory(value: string): boolean {
  if (!value || value.length > 500 || value.startsWith('/') || value.endsWith('/')) return false
  return value.split('/').every((component) => {
    if (!component || component === '.' || component === '..' || component.length > 120) return false
    if (component !== component.trim() || component.endsWith('.')) return false
    if (/[\\:*?"<>|]/.test(component)) return false
    return [...component].every((character) => character.charCodeAt(0) >= 32)
  })
}

export interface MusicDownloadMetadata {
  title: string
  artists: string[]
  release: {
    title: string
    artists: string[]
    releaseDate: string | null
    discNumber: number | null
    trackNumber: number | null
  } | null
}

export function buildMusicDownloadSubdirectory(metadata: MusicDownloadMetadata): string {
  const artistCredit = metadata.release?.artists.length ? metadata.release.artists : metadata.artists
  const artist = sanitizeDownloadPathComponent(artistCredit.join(', '), 'Unknown Artist', 120)
  const releaseTitle = sanitizeDownloadPathComponent(metadata.release?.title ?? '', 'Unknown Release', 100)
  const year = releaseYear(metadata.release?.releaseDate ?? null)
  const release = year && !releaseTitle.endsWith(`(${year})`) ? `${releaseTitle} (${year})` : releaseTitle
  return `${artist}/${release}`
}

export function buildMusicDownloadFilename(metadata: MusicDownloadMetadata, extension: string): string {
  const position = trackPosition(metadata.release?.discNumber ?? null, metadata.release?.trackNumber ?? null)
  const trackArtist = metadata.artists.join(', ')
  const releaseArtist = metadata.release?.artists.join(', ') ?? ''
  const artistPrefix = trackArtist && releaseArtist && trackArtist !== releaseArtist ? `${trackArtist} - ` : ''
  const fallback = trackArtist ? `${trackArtist} - ${metadata.title}` : metadata.title
  const basename = sanitizeDownloadPathComponent(
    position ? `${position} ${artistPrefix}${metadata.title}` : fallback,
    'track',
    180,
  )
  const safeExtension = sanitizeDownloadPathComponent(extension.toLowerCase(), 'mp3', 10)
  return `${basename}.${safeExtension}`
}

function releaseYear(value: string | null): string | null {
  const match = value?.match(/^(\d{4})/)
  return match?.[1] ?? null
}

function trackPosition(discNumber: number | null, trackNumber: number | null): string | null {
  if (!trackNumber || trackNumber < 1) return null
  const disc = discNumber && discNumber > 0 ? discNumber : 1
  return `${String(disc).padStart(2, '0')}-${String(trackNumber).padStart(2, '0')}`
}

export function sanitizeDownloadPathComponent(value: string, fallback: string, maxLength: number): string {
  const normalized = [...value.replace(/[\\/:*?"<>|]/g, '_')]
    .map((character) => (character.charCodeAt(0) < 32 ? '_' : character))
    .join('')
    .trim()
  const sanitized = [...normalized]
    .slice(0, maxLength)
    .join('')
    .replace(/[. ]+$/, '')
  return sanitized || fallback
}
