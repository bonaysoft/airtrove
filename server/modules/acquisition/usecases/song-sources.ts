import type { Env } from '@server/env'
import { buildMediaKey, buildMusicBrainzMediaKey } from '@shared/media-key'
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
  if (sources.length === 0 || !deps.platformTrackIds) return null
  const confirmed = await deps.platformTrackIds.forRecording(song.recordingMbid).catch(() => undefined)
  if (!confirmed) return null
  const recordingKey = buildMusicBrainzMediaKey('recording', song.recordingMbid)
  for (const source of sources) {
    const platform = source.platform.id
    for (const trackId of confirmed[platform]?.trackIds ?? []) {
      const mediaKey = buildMediaKey({ provider: platform, resourceType: 'track', id: trackId })
      if (excluded?.has(mediaKey)) continue
      const known = await deps.songsRepo.findByMediaKey(mediaKey)
      if (known?.musicbrainz.recordingKey && known.musicbrainz.recordingKey !== recordingKey) continue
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
      const now = Date.now()
      await deps.songsRepo.setMatch(itemId, { recordingKey, albumKey: song.albumKey, checkedAt: now }, now)
      const recorded = await deps.songsRepo.get(itemId)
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
        if (error instanceof MusicResourceUnavailableError) continue
        throw error
      }
    }
  }
  return null
}
