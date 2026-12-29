import { readAbsoluteEpisode, readEpisode } from '@server/kernel/domain/media-file'
import { episodePath, filmPartPath, filmPath, seriesFilePath } from '@server/modules/library'
import { releaseSeasons } from '@shared/release-season'
import type { WantedEpisodes } from '@shared/types/acquisition'
import { parseVideoPath } from '@tftt/airfin-core'
import {
  type ArchiveCandidate,
  type ArchiveWork,
  baseName,
  containsPhrase,
  extensionOf,
  type Identified,
  nameKey,
  type Refusal,
  stemOf,
} from '../archive'

export interface Film {
  title: string
  year: number | null
  tmdbId: number
  titles: string[]
  releaseTitle?: string | null
  runtimeMinutes?: number | null
}

export interface Series {
  title: string
  year: number | null
  tmdbId: number
  releaseTitle: string | null
}

const PART_MARKER = /(?<![\p{L}\p{N}])(?:cd|dis[ck]|part|pt)[\s._-]*(\d{1,2})(?![\p{L}\p{N}])/iu

export function filmWork(film: Film): ArchiveWork & Film {
  return {
    kind: 'movie',
    ...film,
    accept: ['video'],
    isLengthChecked: isLengthChecked(film),
    duplicates: 'keep-first',
    identify(files, directories) {
      const results: Identified[] = []
      const features: ArchiveCandidate[] = []
      for (const file of [...files].sort((a, b) => b.sizeBytes - a.sizeBytes)) {
        if (readEpisode(baseName(file.path))) results.push({ file, reason: 'episode-in-film' })
        else features.push(file)
      }
      const [main, ...rest] = features
      if (!main) return results
      const parted = partOf(main.path) === null ? [] : rest.filter((file) => partOf(file.path) !== null)
      const parts = new Set([main, ...parted].map((file) => partOf(file.path))).size > 1 ? parted : []
      for (const file of rest) if (!parts.includes(file)) results.push({ file, reason: 'extra-video' })
      if (!parts.length) {
        const path = filmPath(film, extensionOf(main.path), directories)
        return [{ file: main, path, position: path.toLowerCase() }, ...results]
      }
      for (const file of [main, ...parts]) {
        const part = partOf(file.path) as number
        results.push({ file, path: filmPartPath(film, part, extensionOf(file.path), directories), position: `${part}` })
      }
      return results
    },
    check(placed) {
      const main = placed[0]
      if (main && namesAnotherFilm(film, main.file.path)) return { reason: 'names-another-work' }
      return farShorterThanFilm(
        film,
        placed.map(({ file }) => file),
      )
    },
  }
}

// [spec: requests/season-share-episodes]
export function episodesWork(series: Series, wanted?: WantedEpisodes): ArchiveWork & Series {
  const season = onlySeason(series.releaseTitle)
  const wants = (seasonNumber: number | null, episodeNumber: number) =>
    !wanted || (seasonNumber === wanted.seasonNumber && wanted.episodeNumbers.includes(episodeNumber))
  return {
    kind: 'series',
    ...series,
    accept: ['video'],
    duplicates: 'keep-first',
    identify(files, directories) {
      return [...files]
        .sort((a, b) => b.sizeBytes - a.sizeBytes)
        .map((file) => {
          const extension = extensionOf(file.path)
          const name = baseName(file.path)
          const episode = readEpisode(name)
          if (episode) {
            if (!wants(episode.seasonNumber, episode.episodeNumber)) return { file, reason: 'not-wanted-episode' }
            const path = episodePath(series, episode, extension, directories)
            return { file, path, position: path.toLowerCase(), episodeNumber: episode.episodeNumber }
          }
          const absolute = readAbsoluteEpisode(name)
          if (absolute !== null) {
            const fileSeason = wanted ? (onlySeason(file.path) ?? season ?? wanted.seasonNumber) : season
            if (!wants(fileSeason, absolute)) return { file, reason: 'not-wanted-episode' }
            const path = seriesFilePath(series, fileSeason, name, extension, directories)
            return { file, path, position: path.toLowerCase(), ...(wanted ? { episodeNumber: absolute } : {}) }
          }
          const parsed = parseVideoPath(file.path, 'tvshows')
          if (parsed.mediaType !== 'episode' || parsed.seasonNumber == null || parsed.episodeNumber == null) {
            return { file, reason: 'no-episode-number' }
          }
          if (!wants(parsed.seasonNumber, parsed.episodeNumber)) return { file, reason: 'not-wanted-episode' }
          const numbered = { seasonNumber: parsed.seasonNumber, episodeNumber: parsed.episodeNumber }
          const path = episodePath(series, numbered, extension, directories)
          return { file, path, position: path.toLowerCase(), episodeNumber: parsed.episodeNumber }
        })
    },
  }
}

function partOf(path: string): number | null {
  const segments = path.split('/')
  const name = segments.at(-1) as string
  const stem = name.slice(0, name.length - extensionOf(name).length - 1)
  for (const text of [stem, segments.at(-2) ?? '']) {
    const part = text.match(PART_MARKER)
    if (part) return Number(part[1])
  }
  return null
}

const SHORTEST_CHECKED_MINUTES = 40

function isLengthChecked({ runtimeMinutes }: Film): boolean {
  return Boolean(runtimeMinutes && runtimeMinutes >= SHORTEST_CHECKED_MINUTES)
}

// [spec: downloads/tasks/archive/fake-film-refused]
function farShorterThanFilm({ runtimeMinutes }: Film, files: ArchiveCandidate[]): Refusal | null {
  if (!runtimeMinutes || runtimeMinutes < SHORTEST_CHECKED_MINUTES || !files.length) return null
  let lengthMs = 0
  for (const { durationMs } of files) {
    if (!durationMs) return null
    lengthMs += durationMs
  }
  return lengthMs < (runtimeMinutes * 60_000) / 2
    ? { reason: 'far-shorter-than-film', fileMinutes: Math.round(lengthMs / 60_000), filmMinutes: runtimeMinutes }
    : null
}

function namesAnotherFilm(film: Film, path: string): boolean {
  const parsed = parseVideoPath(path, 'movies')
  if (parsed.mediaType !== 'movie' || !parsed.year || !film.year) return false
  if (Math.abs(parsed.year - film.year) <= 1) return false
  const mentions = [stemOf(path), path.split('/').at(-2) ?? '', film.releaseTitle ?? ''].map(nameKey)
  return !film.titles.some((title) => mentions.some((text) => containsPhrase(text, nameKey(title))))
}

function onlySeason(releaseTitle: string | null): number | null {
  const seasons = releaseSeasons(releaseTitle ?? '')
  return seasons.length === 1 ? seasons[0] : null
}
