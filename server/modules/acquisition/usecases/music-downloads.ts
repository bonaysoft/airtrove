import type { Env } from '@server/env'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import type { SongRecord, SongSource } from '@server/modules/library'
import { isSongKeptBy } from '@server/modules/shelf'
import {
  buildMusicDownloadFilename,
  buildMusicDownloadSubdirectory,
  DEFAULT_MUSIC_DOWNLOAD_QUALITY,
  getDownloadResourceDirectory,
} from '@shared/download-metadata'
import { isDownloadFinished } from '@shared/downloads'
import type { MusicDownloadQuality } from '@shared/types/acquisition'
import { newDownloadRecord } from '../domain/download'
import { buildMusicFileTags, type MusicFileTags } from '../music-tags'
import {
  type DownloadRecord,
  MusicResourceUnavailableError,
  type MusicTrackAvailabilityResult,
  type ResolvedMusicResource,
} from '../ports'
import { startDownloadTask } from './agent-dispatch'
import type { Deps } from './deps'
import { pickAutomaticDownloader, rerouteQueuedDownloads } from './download-routing'
import { readMusicDownloadKey, signMusicDownloadKey } from './music-download-address'
import { musicPlatformCanDownload } from './music-platforms'
import { type OpenMusicSource, openPlatformMusicSource, recordMusicSourceAnswer } from './music-sources'
import { pickTargetStorage } from './storage-routing'

export type DownloadableSong = Omit<SongRecord, 'source'> & {
  source: SongSource
  release: Parameters<typeof buildMusicFileTags>[0]['release']
}

function releaseFromTitle(title: string | undefined | null, artists: string[]) {
  return title
    ? {
        title,
        artists,
        trackNumber: null,
        discNumber: null,
        releaseDate: null,
        coverUrl: null,
      }
    : null
}

export function downloadableSong(song: SongRecord): DownloadableSong | null {
  if (!song.source) return null
  const release = song.album ?? releaseFromTitle(song.originalAlbum, song.artists)
  return { ...song, source: song.source, release }
}

const MUSIC_DOWNLOAD_ADDRESS_TTL_MS = 24 * 60 * 60 * 1000
export class MusicDownloadError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 401 | 404 | 409 | 410 | 502,
    public readonly problemType:
      | 'music-download-unavailable'
      | 'music-source-not-configured' = 'music-download-unavailable',
  ) {
    super(message)
    this.name = 'MusicDownloadError'
  }
}

export class MusicSourceNotConfiguredError extends MusicDownloadError {
  constructor(platform: string) {
    super(`No music source is set up for ${platform}.`, 409, 'music-source-not-configured')
    this.name = 'MusicSourceNotConfiguredError'
  }
}

export async function resolveLocalMusicDownload(deps: Deps, env: Env, userId: string, mediaKey: string) {
  const song = await deps.songsRepo.findByMediaKey(mediaKey)
  const track = song && (await isSongKeptBy(deps, userId, song.id)) ? downloadableSong(song) : null
  if (!track) throw new MusicDownloadError('Music track was not found in the library.', 404)
  return resolveLocalTrack(deps, env, track)
}

export function resolveIndexMusicDownload(
  deps: Deps,
  env: Env,
  track: Awaited<ReturnType<Deps['musicIndex']['search']>>[number],
) {
  return resolveLocalTrack(deps, env, {
    source: { provider: track.source, externalId: track.id },
    title: track.title,
    artists: track.artists,
    durationMs: track.durationMs,
    coverUrl: null,
    release: releaseFromTitle(track.album, track.artists),
  })
}

type LocalTrack = Pick<DownloadableSong, 'title' | 'artists' | 'durationMs' | 'coverUrl' | 'release'> & {
  id?: string
  source: Pick<SongSource, 'provider' | 'externalId'>
}

async function resolveLocalTrack(deps: Deps, env: Env, track: LocalTrack) {
  const platform = track.source.provider
  if (!musicPlatformCanDownload(deps.musicPlatforms.get(platform))) {
    throw new MusicDownloadError('This music provider does not support direct downloads.', 400)
  }
  const source = await openPlatformMusicSource(deps, env, platform)
  if (!source) throw new MusicSourceNotConfiguredError(platform)
  try {
    const resource = await resolvePreferredTrackResource(source, track, DEFAULT_MUSIC_DOWNLOAD_QUALITY)
    await setTrackAvailability(deps, source, track.id, availableResult())
    return {
      resource,
      filename: buildMusicDownloadFilename(track, resource.extension),
      tags: buildMusicFileTags(track),
    }
  } catch (error) {
    await setTrackAvailability(deps, source, track.id, availabilityFromError(error), refusalMessage(error))
    throw toResolutionError(error)
  }
}

export async function startSourceSongDownload(
  deps: Deps,
  env: Env,
  input: {
    userId: string
    source: OpenMusicSource
    track: DownloadableSong
    idempotencyKey: string
    requestId?: string
    forUserId?: string
  },
): Promise<DownloadRecord> {
  const { userId, source, track, idempotencyKey, requestId, forUserId } = input
  const existing = await deps.downloadsRepo.findByIdempotency(userId, idempotencyKey)
  if (existing) return existing
  let resource: ResolvedMusicResource
  try {
    resource = await resolvePreferredTrackResource(source, track, DEFAULT_MUSIC_DOWNLOAD_QUALITY)
    await setTrackAvailability(deps, source, track.id, availableResult())
  } catch (error) {
    await setTrackAvailability(deps, source, track.id, availabilityFromError(error), refusalMessage(error))
    throw error
  }
  const downloader = await pickAutomaticDownloader(deps, env.settings.downloaderOrder)
  const storage = await pickTargetStorage(deps, env, 'music')
  if (!storage) throw new MusicDownloadError('An enabled storage is required for downloads.', 409)
  const now = new Date()
  const id = generateUuidV7(now.getTime())
  const key = await signMusicDownloadKey(env.downloadResourceRefSecret, {
    downloadId: id,
    trackId: track.id,
    quality: resource.quality,
    expiresAt: now.getTime() + MUSIC_DOWNLOAD_ADDRESS_TTL_MS,
  })
  const downloadUrl = new URL(`/api/music/tracks/${encodeURIComponent(track.id)}/content`, env.PUBLIC_APP_ORIGIN)
  downloadUrl.searchParams.set('key', key)
  const targetSubdirectory = buildMusicDownloadSubdirectory(track)
  const record = newDownloadRecord(
    {
      id,
      userId,
      idempotencyKey,
      requestHash: idempotencyKey,
      resourceRef: `music-track:${track.source.mediaKey}`,
      resourceKind: 'music_track',
      resourceKey: track.source.mediaKey,
      downloaderId: downloader.id,
      storageId: storage.id,
      infoHash: null,
      spec: {
        sourceType: 'http',
        uri: downloadUrl.toString(),
        title: buildMusicDownloadFilename(track, resource.extension),
        category: 'media:music',
        targetSubdirectory,
        targetFolder: [getDownloadResourceDirectory('media:music', storage.options?.directories), targetSubdirectory]
          .filter(Boolean)
          .join('/'),
        tags: [],
      },
      isAutoRouted: true,
      requestId: requestId ?? null,
      forUserId: forUserId ?? null,
    },
    now,
  )
  if (!(await deps.downloadsRepo.create(record))) {
    const raced = await deps.downloadsRepo.findByIdempotency(userId, idempotencyKey)
    if (raced) return raced
    throw new Error('The song download disappeared while it was created.')
  }
  const started = await startDownloadTask(deps, env, record, { downloader })
  if (started.status !== 'queued') return started
  const [moved] = await rerouteQueuedDownloads(deps, env, started.id)
  return moved ?? started
}

export async function resolveMusicTrackDownload(
  deps: Deps,
  env: Env,
  trackId: string,
  key: string,
): Promise<{ resource: ResolvedMusicResource; filename: string; tags: MusicFileTags }> {
  const grant = await readMusicDownloadKey(env.downloadResourceRefSecret, trackId, key)
  if (!grant) throw new MusicDownloadError('Music download key is invalid.', 401)
  if (grant.expiresAt <= Date.now()) throw new MusicDownloadError('Music download key has expired.', 410)

  const song = await deps.songsRepo.get(trackId)
  if (!song) throw new MusicDownloadError('Music track was not found.', 404)
  const download = await deps.downloadsRepo.findById(grant.downloadId)
  if (
    download?.resourceKind !== 'music_track' ||
    isDownloadFinished(download.status) ||
    download.cancellationCreatedAt
  ) {
    throw new MusicDownloadError('Music download key is invalid.', 401)
  }
  const named =
    song.source?.mediaKey === download.resourceKey ? song : await deps.songsRepo.findByMediaKey(download.resourceKey)
  const track = named?.id === song.id ? downloadableSong(named) : null
  if (!track) throw new MusicDownloadError('Music download key is invalid.', 401)
  const platform = track.source.provider
  if (!musicPlatformCanDownload(deps.musicPlatforms.get(platform))) {
    throw new MusicDownloadError('This music provider does not support direct downloads.', 400)
  }

  const source = await openPlatformMusicSource(deps, env, platform)
  if (!source) throw new MusicSourceNotConfiguredError(platform)

  try {
    const resource = await resolveTrackResource(source, track, grant.quality)
    await setTrackAvailability(deps, source, track.id, availableResult())
    return {
      resource,
      filename: download.spec.title ?? buildMusicDownloadFilename(track, resource.extension),
      tags: buildMusicFileTags(track),
    }
  } catch (error) {
    await setTrackAvailability(deps, source, track.id, availabilityFromError(error), refusalMessage(error))
    throw toResolutionError(error)
  }
}

async function setTrackAvailability(
  deps: Deps,
  { source }: OpenMusicSource,
  trackId: string | undefined,
  availability: MusicTrackAvailabilityResult,
  message: string | null = null,
): Promise<void> {
  if (trackId)
    await deps.songAvailabilityRepo.save(source.id, [{ itemId: trackId, ...availability, checkedAt: Date.now() }])
  await recordMusicSourceAnswer(deps, source, availability, message)
}

function availableResult(): MusicTrackAvailabilityResult {
  return { status: 'available', reason: null, providerCode: '200', providerDetails: {} }
}

function refusalMessage(error: unknown): string | null {
  return error instanceof MusicResourceUnavailableError ? error.message : null
}

function availabilityFromError(error: unknown): MusicTrackAvailabilityResult {
  if (error instanceof MusicResourceUnavailableError) return error.availability
  return { status: 'unknown', reason: 'provider_error', providerCode: null, providerDetails: {} }
}

function resolveTrackResource(
  { source, session }: OpenMusicSource,
  track: LocalTrack,
  quality: MusicDownloadQuality,
): Promise<ResolvedMusicResource> {
  if (track.source.provider !== source.platform)
    throw new Error(`The ${source.platform} source cannot fetch this song.`)
  return session.resolve({ trackId: track.source.externalId, quality, durationMs: track.durationMs })
}

async function resolvePreferredTrackResource(
  source: OpenMusicSource,
  track: LocalTrack,
  preferredQuality: MusicDownloadQuality,
  fallbackDelayMs = 0,
): Promise<ResolvedMusicResource> {
  let unavailable: MusicResourceUnavailableError | null = null
  const qualities = qualityFallbacks(preferredQuality)
  for (const [index, quality] of qualities.entries()) {
    try {
      return await resolveTrackResource(source, track, quality)
    } catch (error) {
      if (!(error instanceof MusicResourceUnavailableError)) throw error
      const { reason } = error.availability
      if (reason === 'authentication_required' || reason === 'risk_control' || reason === 'rate_limited') throw error
      unavailable = error
      if (fallbackDelayMs > 0 && index < qualities.length - 1) await delay(fallbackDelayMs)
    }
  }
  throw unavailable ?? new MusicResourceUnavailableError('The full track is not available for this account.')
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function qualityFallbacks(preferred: MusicDownloadQuality): MusicDownloadQuality[] {
  if (preferred === 'hires') return ['hires', 'lossless', 'exhigh', 'standard']
  if (preferred === 'lossless') return ['lossless', 'exhigh', 'standard']
  if (preferred === 'exhigh') return ['exhigh', 'standard']
  return ['standard']
}

function toResolutionError(error: unknown): MusicDownloadError {
  const message = error instanceof Error ? error.message : 'Music resource resolution failed.'
  return new MusicDownloadError(message, error instanceof MusicResourceUnavailableError ? 409 : 502)
}
