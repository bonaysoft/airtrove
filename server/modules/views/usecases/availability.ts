import type { DownloadRecord } from '@server/modules/acquisition'
import {
  availabilityState,
  compareFileQuality,
  downloadEpisodes,
  downloadHoldsSeason,
  downloadProgress,
  IN_FLIGHT_DOWNLOAD_STATUSES,
  isStreamableNow,
  mayOpenDownload,
  type TorrentFile,
  type Viewer,
} from '@server/modules/acquisition'
import type { MediaFileRecord } from '@server/modules/library'
import type { RequestRecord } from '@server/modules/requests'
import type { StorageRecord } from '@server/modules/storage'
import { buildTmdbMediaKey, parseTmdbMediaKey } from '@shared/media-key'
import type {
  AvailabilityDownload,
  AvailabilityRequest,
  EpisodeAvailability,
  EpisodeDownload,
  MediaVersion,
  PlayableFile,
  SeasonAvailability,
  TitleAvailability,
} from '@shared/types/views'
import type { Deps } from './deps'
import { groupVersions, locationRank, readFileTech } from './media-version'

export const MAX_AVAILABILITY_TITLES = 50

export interface AvailabilityLinks {
  mediaFileStream(fileId: string): string
  downloadFiles(downloadId: string): string
  downloadFileStream(downloadId: string, fileIdx: number): string
}

export class AvailabilityKeyError extends Error {
  constructor(mediaKey: string) {
    super(`"${mediaKey}" is not a TMDB film or series key such as tmdb:movie:550 or tmdb:tv:1399.`)
    this.name = 'AvailabilityKeyError'
  }
}

export async function getTitleAvailability(
  deps: Deps,
  viewer: Viewer,
  mediaKeys: readonly string[],
  links: AvailabilityLinks,
): Promise<TitleAvailability[]> {
  const titles = [...new Set(mediaKeys)].map((mediaKey) => {
    const parsed = parseTmdbMediaKey(mediaKey)
    if (!parsed) throw new AvailabilityKeyError(mediaKey)
    return { mediaKey, ...parsed }
  })
  const movieIds = titles.filter((title) => title.kind === 'movie').map((title) => title.tmdbId)
  const seriesIds = titles.filter((title) => title.kind === 'tv').map((title) => title.tmdbId)
  const keys = titles.map((title) => title.mediaKey)
  const [movieFiles, seasonCounts, downloads, requests, storages] = await Promise.all([
    deps.mediaFilesRepo.listByTitles('movie', movieIds),
    deps.mediaFilesRepo.countSeriesEpisodes(seriesIds),
    deps.downloadsRepo.listForMedia(keys, IN_FLIGHT_DOWNLOAD_STATUSES),
    deps.requestsRepo.listForItems(viewer.userId, keys),
    movieIds.length > 0 ? enabledStorages(deps) : Promise.resolve([]),
  ])
  const fulfilled = await deps.requestsRepo.listByDownloads(downloads.map((download) => download.id))

  return titles.map((title): TitleAvailability => {
    const versions =
      title.kind === 'movie'
        ? mediaVersions(
            movieFiles.filter((file) => file.tmdbId === title.tmdbId),
            storages,
            links,
          )
        : []
    const seasons =
      title.kind === 'tv'
        ? seasonCounts
            .filter((count) => count.tmdbId === title.tmdbId)
            .map(({ seasonNumber, episodeCount }) => ({ seasonNumber, episodeCount }))
        : []
    const titleDownloads = downloads.filter((download) => download.resourceKey === title.mediaKey)
    const titleRequests = latestPerItem(requests.filter((request) => request.mediaKey === title.mediaKey))
    return {
      mediaKey: title.mediaKey,
      kind: title.kind,
      state: availabilityState({
        hasFiles: versions.length > 0 || seasons.length > 0,
        downloading: titleDownloads.length > 0,
        requestStatuses: titleRequests.map((request) => request.status),
      }),
      versions,
      seasons,
      downloads: titleDownloads.map((download) =>
        availabilityDownload(deps, download, viewer, requestersOf(fulfilled, download.id), links),
      ),
      requests: titleRequests.map(availabilityRequest),
    }
  })
}

export async function getSeasonAvailability(
  deps: Deps,
  viewer: Viewer,
  input: { tmdbId: number; seasonNumber: number },
  links: AvailabilityLinks,
): Promise<SeasonAvailability> {
  const { seasonNumber } = input
  const mediaKey = buildTmdbMediaKey('tv', input.tmdbId)
  const [files, downloads, requests, storages] = await Promise.all([
    deps.mediaFilesRepo.listByTitles('series', [input.tmdbId], seasonNumber),
    deps.downloadsRepo.listForMedia([mediaKey], IN_FLIGHT_DOWNLOAD_STATUSES),
    deps.requestsRepo.listForItems(viewer.userId, [mediaKey]),
    enabledStorages(deps),
  ])
  const fulfilled = await deps.requestsRepo.listByDownloads(downloads.map((download) => download.id))
  const holding = downloads.filter((download) =>
    downloadHoldsSeason(
      {
        releaseTitle: download.spec.title ?? null,
        requestSeasons: fulfilled
          .filter((request) => request.downloadId === download.id)
          .map((request) => request.seasonNumber),
      },
      seasonNumber,
    ),
  )
  const request = requests.find((candidate) => candidate.seasonNumber === seasonNumber) ?? null
  const requestStatuses = request ? [request.status] : []

  const episodeFiles = new Map<number, MediaFileRecord[]>()
  for (const file of files) {
    if (file.episodeNumber === null) continue
    episodeFiles.set(file.episodeNumber, [...(episodeFiles.get(file.episodeNumber) ?? []), file])
  }
  const episodeDownloads = new Map<number, EpisodeDownload>()
  let wholeSeason = false
  for (const download of holding) {
    const playable = isPlayable(deps, download, viewer, requestersOf(fulfilled, download.id))
    const held = downloadEpisodes(download.spec.title ?? null, await torrentFiles(deps, download), seasonNumber)
    if (held.wholeSeason) {
      wholeSeason = true
      continue
    }
    for (const [episodeNumber, fileIdx] of held.episodes) {
      const current = episodeDownloads.get(episodeNumber)
      if (current && (current.playable || !playable) && (current.fileIdx !== null || fileIdx === null)) continue
      episodeDownloads.set(episodeNumber, {
        downloadId: download.id,
        fileIdx,
        playable,
        links: playable && fileIdx !== null ? { stream: links.downloadFileStream(download.id, fileIdx) } : null,
      })
    }
  }

  const episodeNumbers = [...new Set([...episodeFiles.keys(), ...episodeDownloads.keys()])].sort((a, b) => a - b)
  const episodes = episodeNumbers.map((episodeNumber): EpisodeAvailability => {
    const versions = mediaVersions(episodeFiles.get(episodeNumber) ?? [], storages, links)
    const download = episodeDownloads.get(episodeNumber) ?? null
    return {
      episodeNumber,
      state: availabilityState({
        hasFiles: versions.length > 0,
        downloading: download !== null || wholeSeason,
        requestStatuses,
      }),
      versions,
      download,
    }
  })

  return {
    mediaKey,
    seasonNumber,
    state: availabilityState({ hasFiles: files.length > 0, downloading: holding.length > 0, requestStatuses }),
    episodes,
    otherEpisodes: availabilityState({ hasFiles: false, downloading: wholeSeason, requestStatuses }),
    unplacedFiles: files
      .filter((file) => file.episodeNumber === null)
      .sort(compareFileQuality)
      .map((file) => playableFile(file, links)),
    downloads: holding.map((download) =>
      availabilityDownload(deps, download, viewer, requestersOf(fulfilled, download.id), links),
    ),
    request: request ? availabilityRequest(request) : null,
  }
}

async function torrentFiles(deps: Deps, download: DownloadRecord): Promise<TorrentFile[] | null> {
  if (!deps.downloaderHub || !isStreamableNow({ status: download.status, sourceType: download.spec.sourceType })) {
    return null
  }
  try {
    const layout = await deps.downloaderHub.getStreamLayout(download.downloaderId, download.id)
    return layout?.files.map(({ fileIdx, path, length }) => ({ fileIdx, path, length })) ?? null
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'availability.layout_failed',
        downloadId: download.id,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return null
  }
}

function latestPerItem(requests: readonly RequestRecord[]): RequestRecord[] {
  const seen = new Set<number | null>()
  return requests.filter((request) => {
    if (seen.has(request.seasonNumber)) return false
    seen.add(request.seasonNumber)
    return true
  })
}

function requestersOf(requests: readonly RequestRecord[], downloadId: string): string[] {
  return requests.filter((request) => request.downloadId === downloadId).map((request) => request.requestedByUserId)
}

function isPlayable(
  deps: Pick<Deps, 'streamBuffer'>,
  download: DownloadRecord,
  viewer: Viewer,
  requesterIds: readonly string[],
): boolean {
  return (
    Boolean(deps.streamBuffer) &&
    isStreamableNow({ status: download.status, sourceType: download.spec.sourceType }) &&
    mayOpenDownload(viewer, download, requesterIds)
  )
}

function availabilityDownload(
  deps: Pick<Deps, 'streamBuffer'>,
  download: DownloadRecord,
  viewer: Viewer,
  requesterIds: readonly string[],
  links: AvailabilityLinks,
): AvailabilityDownload {
  const playable = isPlayable(deps, download, viewer, requesterIds)
  return {
    id: download.id,
    status: download.status,
    stage: download.stage,
    downloadedBytes: download.downloadedBytes,
    totalBytes: download.totalBytes,
    progress: downloadProgress(download.downloadedBytes, download.totalBytes),
    playable,
    links: playable ? { files: links.downloadFiles(download.id) } : null,
  }
}

function availabilityRequest(request: RequestRecord): AvailabilityRequest {
  return {
    id: request.id,
    status: request.status,
    seasonNumber: request.seasonNumber,
    rejectionReason: request.rejectionReason,
  }
}

function playableFile(file: MediaFileRecord, links: AvailabilityLinks): PlayableFile {
  return {
    id: file.id,
    fileName: file.fileName,
    sizeBytes: file.sizeBytes,
    quality: file.quality,
    tech: readFileTech(file.fileName),
    seasonNumber: file.seasonNumber,
    episodeNumber: file.episodeNumber,
    links: { stream: links.mediaFileStream(file.id) },
  }
}

export function mediaVersions(
  files: readonly MediaFileRecord[],
  storages: readonly StorageRecord[],
  links: AvailabilityLinks,
): MediaVersion[] {
  const byId = new Map(storages.map((storage) => [storage.id, storage]))
  const reachable = files.filter((file) => byId.has(file.storageId))
  return groupVersions(reachable).map((copies): MediaVersion => {
    const locations = copies
      .map((file) => ({ file, storage: byId.get(file.storageId) as StorageRecord }))
      .sort((a, b) => locationRank(a.storage.healthStatus) - locationRank(b.storage.healthStatus))
      .map(({ file, storage }) => ({
        fileId: file.id,
        storageId: storage.id,
        storageName: storage.name,
        links: { stream: links.mediaFileStream(file.id) },
      }))
    const first = copies.find((file) => file.id === locations[0]?.fileId) ?? (copies[0] as MediaFileRecord)
    return {
      id: first.id,
      fileName: first.fileName,
      sizeBytes: first.sizeBytes,
      quality: first.quality,
      tech: readFileTech(first.fileName),
      seasonNumber: first.seasonNumber,
      episodeNumber: first.episodeNumber,
      locations,
      links: { stream: links.mediaFileStream(first.id) },
    }
  })
}

async function enabledStorages(deps: Deps): Promise<StorageRecord[]> {
  return (await deps.storagesRepo?.listEnabled()) ?? []
}
