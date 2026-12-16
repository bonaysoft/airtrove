import type { LibraryKind, MediaKind } from './types/common'

const MUSICBRAINZ_MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isMusicBrainzId(value: string): boolean {
  return MUSICBRAINZ_MBID_PATTERN.test(value)
}

export interface MediaKeyParts {
  provider: string
  resourceType: string
  id: string
}

export function buildMediaKey(parts: MediaKeyParts): string {
  return `${parts.provider}:${parts.resourceType}:${parts.id}`
}

export function parseMediaKey(value: string): MediaKeyParts | null {
  const [provider, resourceType, id, extra] = value.split(':')
  if (!provider || !resourceType || !id || extra !== undefined) return null
  return { provider, resourceType, id }
}

export function buildTmdbMediaKey(kind: MediaKind, tmdbId: number): string {
  return buildMediaKey({ provider: 'tmdb', resourceType: kind, id: String(tmdbId) })
}

export function parseTmdbMediaKey(value: string): { kind: MediaKind; tmdbId: number } | null {
  const parts = parseMediaKey(value)
  if (parts?.provider !== 'tmdb') return null
  if (parts.resourceType !== 'movie' && parts.resourceType !== 'tv') return null

  const tmdbId = Number(parts.id)
  if (!Number.isInteger(tmdbId) || tmdbId <= 0 || String(tmdbId) !== parts.id) return null

  return { kind: parts.resourceType, tmdbId }
}

export const AIRMETA_KINDS = ['artist', 'album', 'song', 'book', 'author'] as const
export type AirMetaKind = (typeof AIRMETA_KINDS)[number]

const AIRMETA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const LEGACY_AIRMETA_ID = /^[a-z]{2}-[A-Za-z0-9-]{1,64}$/

export function isCanonicalAirMetaId(value: string): boolean {
  return AIRMETA_UUID.test(value)
}

export function isAirMetaId(value: string): boolean {
  return isCanonicalAirMetaId(value) || LEGACY_AIRMETA_ID.test(value)
}

export function airMetaKey(kind: AirMetaKind, id: string): string {
  return buildMediaKey({ provider: 'airmeta', resourceType: kind, id })
}

export function parseAirMetaKey(value: string): { kind: AirMetaKind; id: string } | null {
  const parts = parseMediaKey(value)
  if (parts?.provider !== 'airmeta' || !(AIRMETA_KINDS as readonly string[]).includes(parts.resourceType)) return null
  return isAirMetaId(parts.id) ? { kind: parts.resourceType as AirMetaKind, id: parts.id } : null
}

export function airMetaIdOf(value: string, kind: AirMetaKind): string | null {
  const key = parseAirMetaKey(value)
  return key?.kind === kind ? key.id : null
}

export function editionKey(releaseMbid: string): string {
  return buildMediaKey({ provider: 'musicbrainz', resourceType: 'release', id: releaseMbid })
}

export function parseEditionKey(value: string): string | null {
  const parts = parseMediaKey(value)
  return parts?.provider === 'musicbrainz' && parts.resourceType === 'release' && isMusicBrainzId(parts.id)
    ? parts.id
    : null
}

export function musicRequestTarget(value: string): 'album' | 'song' | 'artist' | null {
  const key = parseAirMetaKey(value)
  if (key?.kind === 'album') return 'album'
  if (key?.kind === 'song') return 'song'
  if (key?.kind === 'artist') return 'artist'
  return null
}

export function getMediaKeyLibraryKind(value: string): LibraryKind | null {
  const tmdb = parseTmdbMediaKey(value)
  if (tmdb) return tmdb.kind
  const key = parseAirMetaKey(value)
  if (key?.kind === 'album') return 'music'
  if (key?.kind === 'book') return 'book'
  return null
}
