import { parseTmdbMediaKey } from '@shared/media-key'
import { analyzeIndexerRelease } from '@shared/release-analysis'
import { releaseSeasons } from '@shared/release-season'
import type { MediaFileMediaType, MediaFileQuality } from '@shared/types/library'

const VIDEO_EXTENSIONS = new Set(['mkv', 'mp4', 'm4v', 'avi', 'mov', 'ts', 'm2ts', 'wmv', 'flv', 'webm', 'iso'])

export interface ArchivedFile {
  downloadId: string
  mediaKey: string
  releaseTitle: string | null
  infoHash: string | null
  storageId: string
  objectKey: string
  fileName: string
  contentType: string | null
  sizeBytes: number
  fileIdx: number | null
  category?: string | null
}

export interface MediaFilePlacement {
  tmdbId: number
  mediaType: MediaFileMediaType
  seasonNumber: number | null
  episodeNumber: number | null
  quality: MediaFileQuality
}

export function placeArchivedFile(file: ArchivedFile): MediaFilePlacement | null {
  const media = parseTmdbMediaKey(file.mediaKey)
  if (!media || !isVideoFile(file.fileName, file.contentType)) return null
  const quality = readQuality(file.releaseTitle, file.fileName)
  if (media.kind === 'movie') {
    return { tmdbId: media.tmdbId, mediaType: 'movie', seasonNumber: null, episodeNumber: null, quality }
  }
  const episode = readEpisode(file.fileName)
  return {
    tmdbId: media.tmdbId,
    mediaType: 'series',
    seasonNumber: episode?.seasonNumber ?? onlySeason(file.fileName) ?? onlySeason(file.releaseTitle ?? ''),
    episodeNumber: episode?.episodeNumber ?? null,
    quality,
  }
}

function isVideoFile(fileName: string, contentType: string | null): boolean {
  if (contentType?.startsWith('video/')) return true
  const extension = fileName.split('.').pop()?.toLowerCase()
  return extension !== undefined && VIDEO_EXTENSIONS.has(extension)
}

export function readEpisode(fileName: string): { seasonNumber: number; episodeNumber: number } | null {
  const text = fileName.replace(/[._]/g, ' ')
  const match =
    text.match(/(?<![a-z0-9])s(\d{1,2})[\s-]*e(\d{1,4})(?!\d)/i) ??
    text.match(/(?<![a-z0-9])(\d{1,2})x(\d{1,3})(?!\d)/i)
  if (!match) return null
  return { seasonNumber: Number(match[1]), episodeNumber: Number(match[2]) }
}

export interface AbsoluteEpisodeName {
  number: number
  before: string
  after: string
}

export function readAbsoluteEpisodeName(fileName: string): AbsoluteEpisodeName | null {
  const name = fileName.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/_/g, ' ')
  const match =
    name.match(/\s-\s(\d{1,4})(?:v\d)?(?=$|[\s[(])/) ??
    name.match(/(?<![a-z0-9])ep?(\d{1,4})(?:v\d)?(?![a-z0-9])/i) ??
    name.match(/第(\d{1,4})[话話集]/)
  if (!match || match.index === undefined) return null
  const number = Number(match[1])
  if (!(number > 0)) return null
  return { number, before: name.slice(0, match.index), after: name.slice(match.index + match[0].length) }
}

export function readAbsoluteEpisode(fileName: string): number | null {
  return readAbsoluteEpisodeName(fileName)?.number ?? null
}

function onlySeason(title: string): number | null {
  const seasons = releaseSeasons(title)
  return seasons.length === 1 ? seasons[0] : null
}

export function readFileQuality(fileName: string): MediaFileQuality {
  return readQuality(null, fileName)
}

function readQuality(releaseTitle: string | null, fileName: string): MediaFileQuality {
  const analysis = analyzeIndexerRelease({
    title: releaseTitle ?? '',
    fileName,
    categories: [],
    indexerFlags: [],
    seeders: null,
    publishDate: null,
    size: null,
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
  })
  return { resolution: analysis.resolution.id, source: analysis.source.id }
}
