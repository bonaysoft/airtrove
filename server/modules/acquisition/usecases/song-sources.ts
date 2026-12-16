import type { Env } from '@server/env'
import { DEFAULT_METADATA_RETRY_AFTER_SECONDS, MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { identifySong, identifySourceSong, type SongRecord } from '@server/modules/library'
import type { RecordingPlatformTracks } from '@server/modules/metadata'
import { airMetaIdOf, buildMediaKey } from '@shared/media-key'
import { musicBrainzId } from '@shared/music-external-ids'
import { type DownloadRecord, isMusicSourceBusy, MusicResourceUnavailableError, type WantedSong } from '../ports'
import type { Deps } from './deps'
import { downloadableSong, startSourceSongDownload } from './music-downloads'
import { type OpenMusicSource, openMusicSources, openPlatformMusicSource } from './music-sources'

export async function startSongFromSources(
  deps: Deps,
  env: Env,
  request: { id: string; requestedByUserId: string },
  song: WantedSong,
  idempotencyKey: string,
  excluded?: ReadonlySet<string>,
): Promise<DownloadRecord | null> {
  const start = (source: OpenMusicSource, track: SongRecord, release = track.album) => {
    const downloadable = downloadableSong(track)
    if (!downloadable) throw new Error(`${track.mediaKey} has no platform track to download.`)
    return startSourceSongDownload(deps, env, {
      userId: request.requestedByUserId,
      source,
      track: { ...downloadable, release: release ?? downloadable.release },
      idempotencyKey,
      requestId: request.id,
      forUserId: request.requestedByUserId,
    })
  }
  let interrupted: MusicResourceUnavailableError | undefined
  const handleUnavailable = (error: unknown) => {
    if (!(error instanceof MusicResourceUnavailableError)) throw error
    if (isMusicSourceBusy(error)) {
      interrupted ??= error
      return true
    }
    return error.availability.reason === 'authentication_required'
  }
  const noDownload = (waitSeconds = 0) => {
    if (interrupted) throw interrupted
    if (waitSeconds > 0) throw new MetadataPendingError(waitSeconds)
    return null
  }
  const original = song.originalTrack
  const originalKey =
    original && buildMediaKey({ provider: original.platform, resourceType: 'track', id: original.trackId })
  const track = originalKey ? await deps.songsRepo.findByMediaKey(originalKey) : null
  if (track?.source && !excluded?.has(track.source.mediaKey)) {
    const source = await openPlatformMusicSource(deps, env, track.source.provider)
    if (source) {
      try {
        return await start(source, track)
      } catch (error) {
        handleUnavailable(error)
      }
    }
  }

  const sources = await openMusicSources(deps, env, original?.platform)
  if (sources.length === 0) return noDownload()
  const identity = track ? await identifySourceSong(deps, track) : song
  if (!identity?.albumKey) return noDownload()
  const { songKey, albumKey } = identity
  const songId = airMetaIdOf(songKey, 'song')
  if (!songId) return noDownload()
  const confirmed = await deps.platformTrackIds?.forSong(songId).catch((error: unknown) => {
    if (error instanceof MetadataBusyError || error instanceof MetadataPendingError) throw error
    return undefined
  })
  let waitSeconds = 0
  for (const source of sources) {
    const platform = source.platform.id
    const answer = confirmed?.[platform]
    if (answer?.state === 'pending' || (original && answer?.state !== 'checked')) {
      waitSeconds = Math.max(waitSeconds, answer?.retryAfterSeconds ?? DEFAULT_METADATA_RETRY_AFTER_SECONDS)
    }
    for (const trackId of candidatesOf(song, answer)) {
      const mediaKey = buildMediaKey({ provider: platform, resourceType: 'track', id: trackId })
      if (excluded?.has(mediaKey)) continue
      const known = await deps.songsRepo.findByMediaKey(mediaKey)
      if (known?.identity.songKey && known.identity.songKey !== songKey) continue
      const recordedId =
        known?.id ??
        (
          await deps.songsRepo.record([
            {
              provider: platform,
              externalId: trackId,
              title: song.title,
              artists: song.artists,
              coverUrl: null,
              durationMs: song.lengthMs,
              album: null,
            },
          ])
        )[0]
      if (!recordedId) continue
      await identifySong(deps, recordedId, {
        songKey,
        albumKey,
        ...(song.albumTitle ? { album: { title: song.albumTitle, artists: song.artists } } : {}),
      })
      const recorded = await deps.songsRepo.findByMediaKey(mediaKey)
      if (!recorded) continue
      try {
        return await start(source, recorded, track?.album ?? recorded.album)
      } catch (error) {
        if (handleUnavailable(error)) break
      }
    }
  }
  return noDownload(waitSeconds)
}

function candidatesOf(song: WantedSong, answer: RecordingPlatformTracks[string] | undefined) {
  const group = musicBrainzId(song.albumExternalIds, 'release-group')
  const rank = (id: string) => {
    const edition = answer?.editions?.[id]
    if (song.releaseMbid && edition?.releaseMbid === song.releaseMbid) return 0
    return group && edition?.releaseGroupMbid === group ? 1 : 2
  }
  const ids = [...(answer?.trackIds ?? [])].sort((a, b) => rank(a) - rank(b))
  return new Set(ids)
}
