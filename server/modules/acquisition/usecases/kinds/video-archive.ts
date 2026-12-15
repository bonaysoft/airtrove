import { readAbsoluteEpisode, readEpisode } from '@server/kernel/domain/media-file'
import { episodePath, filmPartPath, filmPath, seriesFilePath } from '@server/modules/library'
import { releaseSeasons } from '@shared/release-season'
import { parseVideoPath } from '@tftt/airfin-core'
import { type ArchiveCandidate, type ArchiveWork, baseName, extensionOf, type Identified, nameKey } from '../archive'

export interface Film {
  title: string
  year: number | null
  tmdbId: number
  titles: string[]
}

export interface Series {
  title: string
  year: number | null
  tmdbId: number
  releaseTitle: string | null
}

const PART_MARKER = /(?:^|[\s._-])(?:cd|dvd|dis[ck]|part|pt)[\s._-]*(\d{1,2})$/iu

export function filmWork(film: Film): ArchiveWork & Film {
  return {
    kind: 'movie',
    ...film,
    accept: ['video'],
    duplicates: 'leave-out',
    identify(files, directories) {
      const results: Identified[] = []
      const features: ArchiveCandidate[] = []
      for (const file of [...files].sort((a, b) => b.sizeBytes - a.sizeBytes)) {
        if (readEpisode(baseName(file.path))) results.push({ file, reason: 'episode-in-film' })
        else features.push(file)
      }
      const [main, ...rest] = features
      if (!main) return results
      const mainPart = partOf(main.path)
      const parts = mainPart === null ? [] : rest.filter((file) => partOf(file.path) !== null)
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
      return main && namesAnotherFilm(film, main.file.path) ? 'names-another-work' : null
    },
  }
}

export function episodesWork(series: Series): ArchiveWork & Series {
  const season = onlySeason(series.releaseTitle)
  return {
    kind: 'series',
    ...series,
    accept: ['video'],
    duplicates: 'leave-out',
    identify(files, directories) {
      return [...files]
        .sort((a, b) => b.sizeBytes - a.sizeBytes)
        .map((file) => {
          const extension = extensionOf(file.path)
          const name = baseName(file.path)
          const episode = readEpisode(name)
          if (episode) {
            const path = episodePath(series, episode, extension, directories)
            return { file, path, position: path.toLowerCase() }
          }
          if (readAbsoluteEpisode(name) === null) return { file, reason: 'no-episode-number' }
          const path = seriesFilePath(series, season, name, extension, directories)
          return { file, path, position: path.toLowerCase() }
        })
    },
  }
}

function partOf(path: string): number | null {
  const segments = path.split('/')
  const name = segments.at(-1) as string
  const stem = name.slice(0, name.length - extensionOf(name).length - 1)
  for (const text of [stem, segments.at(-2) ?? '']) {
    const part = text.trim().match(PART_MARKER)
    if (part) return Number(part[1])
  }
  return null
}

function namesAnotherFilm(film: Film, path: string): boolean {
  const parsed = parseVideoPath(path, 'movies')
  if (parsed.mediaType !== 'movie' || !parsed.year || !film.year) return false
  if (Math.abs(parsed.year - film.year) <= 1) return false
  const named = nameKey(parsed.title)
  return Boolean(named) && !film.titles.some((title) => nameKey(title) === named)
}

function onlySeason(releaseTitle: string | null): number | null {
  const seasons = releaseSeasons(releaseTitle ?? '')
  return seasons.length === 1 ? seasons[0] : null
}
