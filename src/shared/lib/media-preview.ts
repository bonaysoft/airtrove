import type { MediaKind } from '@shared/types/common'
import type { BookDetails, MediaDetails, MediaSearchItem } from '@shared/types/metadata'

export function routeMediaPreview(state: unknown, kind: MediaKind, id: number): MediaDetails | undefined {
  if (!state || typeof state !== 'object' || !('media' in state)) return undefined
  const media = (state as { media?: MediaSearchItem }).media
  if (!media || media.kind !== kind || media.id !== id) return undefined
  return previewDetails(media)
}

export function previewDetails(item: MediaSearchItem): MediaDetails {
  return {
    ...item,
    logoUrl: item.logoUrl ?? null,
    aliases: [],
    englishTitle: null,
    tagline: null,
    status: null,
    homepage: null,
    runtime: null,
    language: null,
    country: null,
    director: null,
    directorId: null,
    writers: [],
    cast: [],
    watch: null,
    videos: [],
    images: [],
    collection: null,
    directorFilms: [],
    recommendations: [],
    similar: [],
    seasons: [],
    releaseInfo: null,
    ids: { tmdb: String(item.id), imdb: null, tvdb: null },
  }
}

export interface BookPreview {
  mediaKey: string
  title: string
  author: string | null
  coverUrl: string | null
}

export function routeBookPreview(state: unknown, mediaKey: string): BookDetails | undefined {
  if (!state || typeof state !== 'object' || !('book' in state)) return undefined
  const book = (state as { book?: BookPreview }).book
  if (!book || book.mediaKey !== mediaKey) return undefined
  return {
    mediaKey: book.mediaKey,
    title: book.title,
    authors: book.author ? [book.author] : [],
    languages: [],
    firstPublishYear: null,
    coverUrl: book.coverUrl,
    isbnCandidates: [],
    editionKeys: [],
    aliases: [],
    description: null,
    subjects: [],
    covers: [],
    workKey: null,
    editionKey: null,
    editions: [],
  }
}

export interface MusicPreview {
  title: string
  subtitle: string | null
  coverUrl: string | null
  round?: boolean
}

export function routeMusicPreview(state: unknown): MusicPreview | undefined {
  if (!state || typeof state !== 'object' || !('music' in state)) return undefined
  const music = (state as { music?: MusicPreview }).music
  return music && typeof music.title === 'string' ? music : undefined
}
