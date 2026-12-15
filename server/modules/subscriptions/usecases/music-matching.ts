import { askOnce } from '@server/modules/metadata'
import { buildMusicBrainzMediaKey } from '@shared/media-key'
import type { Deps } from './deps'

const MATCH_BATCH = 50
const RECHECK_AFTER_MS = 7 * 24 * 60 * 60 * 1000
export async function matchMusicTracks(
  deps: Deps,
  now = new Date(),
  limit = MATCH_BATCH,
): Promise<{ matched: number; notFound: number }> {
  const tracks = await deps.listedSongsRepo.listToMatch(now.getTime() - RECHECK_AFTER_MS, limit)
  if (tracks.length === 0) return { matched: 0, notFound: 0 }
  const matchedIds: string[] = []
  const matchedKeys: string[] = []
  let notFound = 0
  for (const track of tracks) {
    const result = await askOnce(async () => ({
      match: await deps.musicProvider.match({
        title: track.title,
        artist: track.artists[0] ?? null,
        album: track.album?.title ?? null,
        durationMs: track.durationMs,
      }),
    }))
    if (!result) break
    const { match } = result
    await deps.songsRepo.setMatch(
      track.id,
      {
        recordingKey: match ? buildMusicBrainzMediaKey('recording', match.recording) : null,
        albumKey: match ? buildMusicBrainzMediaKey('release-group', match.releaseGroup) : null,
        checkedAt: now.getTime(),
      },
      now.getTime(),
    )
    if (match) {
      matchedIds.push(track.id)
      matchedKeys.push(track.mediaKey)
    } else notFound += 1
  }
  await deps.downloadUploadsRepo?.resumeFiling(matchedKeys)
  return { matched: matchedIds.length, notFound }
}
