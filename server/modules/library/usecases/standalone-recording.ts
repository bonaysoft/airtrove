import { MetadataBusyError } from '@server/kernel/errors'
import { musicSearch, type RecordingEvidence } from '@server/modules/metadata'
import { namesWantedPerformance } from '@shared/indexer-search'
import { musicBrainzId } from '@shared/music-external-ids'
import { selectRecording } from '@tftt/airfin-core'
import { PROVIDERS } from '../domain/item-keys'
import { readTrackTitle } from '../domain/music-file'
import type { FilePlacement } from '../ports'
import type { FileSource, LibraryKindDeps } from './kinds/kind'

type AudioScan = Extract<FileSource, { from: 'scan' }>

function credits(values: string[]) {
  return [
    ...new Set(
      values
        .flatMap((value) => value.split(/[;；、]|,\s+/u))
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ]
}

export async function standaloneRecording(deps: LibraryKindDeps, source: AudioScan): Promise<FilePlacement | null> {
  if (!source.audioEvidence || !deps.composedMusicSearch?.recordings) return null
  const evidence = await source.audioEvidence()
  const durationMs =
    evidence.durationMs ?? (source.media?.durationSeconds ? Math.round(source.media.durationSeconds * 1000) : null)
  const isrcs = [...new Set(evidence.isrcs ?? [])]
  if (!durationMs && !isrcs.length) return null
  const fileTitle = readTrackTitle(source.path)
  const parts = fileTitle.split(/\s+-\s+/u)
  const guess = deps.scannedFiles.read('music', source.path, source.root, source.directories)
  const title = evidence.title?.trim() || parts.at(-1)!.trim()
  const artists = credits(
    evidence.artists?.length ? evidence.artists : [parts.length === 2 ? parts[0]! : (guess?.creator ?? '')],
  )
  if (!title || !artists.length || (!evidence.title && /^\d+$/u.test(title))) return null
  if (
    !namesWantedPerformance(fileTitle, [title]) ||
    !namesWantedPerformance(guess?.title ?? '', [title, evidence.album ?? ''])
  )
    return null
  const search = musicSearch(deps).recordings!
  if ((source.memo?.recordingRetryAt ?? 0) > Date.now()) throw new Error('Recording search is waiting to retry.')
  const candidates: RecordingEvidence[] = []
  try {
    if (!isrcs.length) candidates.push(...(await search({ title, artist: artists[0]! })))
    for (const isrc of isrcs) {
      const page = await search({ isrc })
      if (!page.some((c) => c.isrcs.includes(isrc))) return null
      candidates.push(...page)
    }
  } catch (error) {
    if (!(error instanceof MetadataBusyError)) throw error
    if (source.memo) source.memo.recordingRetryAt = Date.now() + error.retryAfterSeconds * 1000
    throw new Error(error.message, { cause: error })
  }
  const id = selectRecording({ title, artists, durationMs, isrcs }, candidates)
  if (id && evidence.title && !/^\d+$/u.test(fileTitle)) {
    const named = parts.length === 2 ? credits([parts[0]!]) : artists
    if (selectRecording({ title: parts.at(-1)!, artists: named, durationMs, isrcs }, candidates) !== id) return null
  }
  const song = id ? candidates.find((c) => c.id === id) : null
  return song ? recordingPlacement(song, evidence.album, durationMs) : null
}

function recordingPlacement(
  song: RecordingEvidence,
  originalAlbum: string | undefined,
  durationMs: number | null,
): FilePlacement {
  const recording = musicBrainzId(song.externalIds, 'recording')
  const duration = durationMs ?? song.durationMs
  return {
    collection: 'music',
    mediaInfo: { ...(duration ? { durationMs: duration } : {}), ...(originalAlbum ? { originalAlbum } : {}) },
    items: [
      {
        key: { type: 'Audio', provider: PROVIDERS.airmetaStandaloneSong, externalId: song.id },
        ...(recording ? { externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: recording }] } : {}),
        card: {
          title: song.title,
          ...(song.durationMs ? { runtimeTicks: song.durationMs * 10000 } : {}),
          details: { creators: song.artists.map((a) => a.name) },
        },
      },
    ],
  }
}
