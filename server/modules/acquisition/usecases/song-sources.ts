import type { Env } from '@server/env'
import { MetadataBusyError } from '@server/kernel/errors'
import type { RecordingPlatformTracks } from '@server/modules/metadata'
import { airMetaIdOf, buildMediaKey } from '@shared/media-key'
import { type DownloadRecord, MusicResourceUnavailableError, type WantedSong } from '../ports'
import type { Deps } from './deps'
import { downloadableSong, startSourceSongDownload } from './music-downloads'
import { openMusicSources } from './music-sources'

export async function startSongFromSources(
  deps: Deps,
  env: Env,
  request: { id: string; requestedByUserId: string },
  song: WantedSong,
  idempotencyKey: string,
  excluded?: ReadonlySet<string>,
): Promise<DownloadRecord | null> {
  const sources = await openMusicSources(deps, env)
  if (sources.length === 0) return null
  const songKey = song.songKey
  const songId = airMetaIdOf(songKey, 'song')
  const confirmed = songId
    ? await deps.platformTrackIds?.forSong(songId).catch((error: unknown) => {
        if (error instanceof MetadataBusyError) throw error
        return undefined
      })
    : undefined
  for (const source of sources) {
    const platform = source.platform.id
    for (const trackId of candidatesOf(song, platform, confirmed?.[platform])) {
      const mediaKey = buildMediaKey({ provider: platform, resourceType: 'track', id: trackId })
      if (excluded?.has(mediaKey)) continue
      const known = await deps.songsRepo.findByMediaKey(mediaKey)
      if (known?.identity.songKey && known.identity.songKey !== songKey) continue
      const itemId =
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
      if (!itemId) continue
      const original = song.originalTrack?.platform === platform && song.originalTrack.trackId === trackId
      if (original && known?.identity.songKey !== songKey) continue
      const needsMatch = !original
      if (needsMatch) {
        const now = Date.now()
        await deps.songsRepo.setMatch(itemId, { songKey, albumKey: song.albumKey, checkedAt: now }, now)
      }
      const recorded = needsMatch ? await deps.songsRepo.get(itemId) : known
      if (!recorded) continue
      try {
        return await startSourceSongDownload(deps, env, {
          userId: request.requestedByUserId,
          source,
          track: downloadableSong(recorded),
          idempotencyKey,
          requestId: request.id,
          forUserId: request.requestedByUserId,
        })
      } catch (error) {
        if (!(error instanceof MusicResourceUnavailableError)) throw error
        const { reason } = error.availability
        if (reason === 'authentication_required' || reason === 'risk_control' || reason === 'rate_limited') break
      }
    }
  }
  return null
}

function candidatesOf(song: WantedSong, platform: string, answer: RecordingPlatformTracks[string] | undefined) {
  const group = song.musicbrainzReleaseGroup
  const rank = (id: string) => {
    const edition = answer?.editions?.[id]
    if (song.releaseMbid && edition?.releaseMbid === song.releaseMbid) return 0
    return group && edition?.releaseGroupMbid === group ? 1 : 2
  }
  const ids = [...(answer?.trackIds ?? [])].sort((a, b) => rank(a) - rank(b))
  if (song.originalTrack?.platform === platform) ids.unshift(song.originalTrack.trackId)
  return new Set(ids)
}
