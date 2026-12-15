import { z } from 'zod'
import { MusicProviderError, type RecordingLyricsProvider } from '../ports'
import { AIRMETA_ORIGIN, throwIfMetadataBusy } from './metadata-cloud'

const answer = z.object({
  recording: z.string(),
  source: z.enum(['netease', 'qqmusic', 'kugou', 'kuwo', 'lrclib']),
  synced: z.boolean(),
  text: z.string().min(1),
  translation: z.string().min(1).optional(),
})

export function createAirMetaRecordingLyrics(
  origin = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
): RecordingLyricsProvider {
  return {
    async lyrics(recordingMbid) {
      const url = new URL(`/api/music/recordings/${encodeURIComponent(recordingMbid)}/lyrics`, origin)
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {
        throw new MusicProviderError('AirMeta lyrics unavailable', 502, 'LYRICS_FAILED')
      })
      await throwIfMetadataBusy(response, url, origin)
      if (response.status === 404) {
        await response.body?.cancel()
        return null
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new MusicProviderError('Lyrics could not be read', 502, 'LYRICS_FAILED')
      }
      const parsed = answer.safeParse(await response.json().catch(() => null))
      if (!parsed.success || parsed.data.recording !== recordingMbid.toLowerCase()) {
        throw new MusicProviderError('Invalid lyrics response', 502, 'LYRICS_FAILED')
      }
      const { source, synced, text, translation } = parsed.data
      return translation ? { source, synced, text, translation } : { source, synced, text }
    },
  }
}
