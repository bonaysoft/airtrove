import { BodyTooLargeError, readBoundedBody } from '@server/kernel/bounded-body'
import { MetadataBusyError, ResourceNotFoundError } from '@server/kernel/errors'
import { openStoredFile, readAudioEvidence, resolveStorageConfig } from '@server/modules/storage'
import { isSyncedLyrics, MAX_LYRICS_BYTES } from '@shared/lyrics'
import { parseMusicBrainzMediaKey } from '@shared/media-key'
import type { TrackLyrics } from '@shared/types/library'
import { LYRICS_FAILED_RETRY_MS, LYRICS_MISSING_RETRY_MS, lyricsStem, sidecarLyricsKey } from '../domain/lyrics'
import { decodeSubtitleBytes } from '../domain/subtitle-search'
import type { KeptLyrics, MusicLibraryTrackRow } from '../ports'
import type { LibraryDeps } from './deps'

const NO_LYRICS = 'This song has no lyrics.'

type Found = { state: 'found'; lyrics: TrackLyrics } | { state: 'missing' | 'failed' }

export async function readTrackLyrics(
  deps: LibraryDeps,
  credentialsSecret: string,
  trackId: string,
  now = Date.now(),
): Promise<TrackLyrics> {
  const track = await deps.musicLibraryRepo.getFile(trackId)
  if (!track) throw new ResourceNotFoundError('Track not found.')
  const kept = await deps.trackLyricsRepo.get(track.id)
  if (kept?.state === 'found') return kept.lyrics
  if (kept && kept.retryAt > now) throw new ResourceNotFoundError(NO_LYRICS)
  const found = await findLyrics(deps, credentialsSecret, track)
  await deps.trackLyricsRepo.keep(track.id, lyricsStem(track.objectKey), keep(found, now))
  if (found.state === 'found') return found.lyrics
  throw new ResourceNotFoundError(NO_LYRICS)
}

function keep(found: Found, now: number): KeptLyrics {
  if (found.state === 'found') return { ...found, checkedAt: now }
  const wait = found.state === 'missing' ? LYRICS_MISSING_RETRY_MS : LYRICS_FAILED_RETRY_MS
  return { state: found.state, checkedAt: now, retryAt: now + wait }
}

function ownLyrics(source: 'sidecar' | 'tags', text: string | undefined): TrackLyrics | null {
  const trimmed = text?.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim()
  return trimmed ? { source, synced: isSyncedLyrics(trimmed), text: trimmed } : null
}

async function findLyrics(deps: LibraryDeps, credentialsSecret: string, track: MusicLibraryTrackRow): Promise<Found> {
  let unanswered = false
  const reads = [
    () => readSidecar(deps, credentialsSecret, track),
    () => readTags(deps, credentialsSecret, track),
    () => readRecording(deps, track.recordingKey),
  ]
  for (const read of reads) {
    try {
      const lyrics = await read()
      if (lyrics) return { state: 'found', lyrics }
    } catch (error) {
      if (error instanceof MetadataBusyError) throw error
      unanswered = true
    }
  }
  return { state: unanswered ? 'failed' : 'missing' }
}

async function readSidecar(deps: LibraryDeps, credentialsSecret: string, track: MusicLibraryTrackRow) {
  const key = sidecarLyricsKey(track.objectKey)
  if (!key) return null
  const opened = await openStoredFile(deps, credentialsSecret, {
    storageId: track.storageId,
    objectKey: key,
    located: true,
  })
  if (opened.kind !== 'redirect' && opened.kind !== 'proxy') return null
  const response = await deps.storedFileProxy.fetch(
    opened.kind === 'redirect' ? { url: opened.location, headers: {} } : opened.request,
    { method: 'GET' },
  )
  if (response.status === 404 || response.status === 403) {
    await response.body?.cancel()
    return null
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`The sidecar lyrics answered ${response.status}.`)
  }
  try {
    return ownLyrics('sidecar', decodeSubtitleBytes(await readBoundedBody(response, MAX_LYRICS_BYTES)))
  } catch (error) {
    if (error instanceof BodyTooLargeError) return null
    throw error
  }
}

async function readTags(deps: LibraryDeps, credentialsSecret: string, track: MusicLibraryTrackRow) {
  const { config } = await resolveStorageConfig(deps, credentialsSecret, track.storageId)
  const gateway = deps.storageGateways?.[config.kind]
  if (!gateway) return null
  const evidence = await readAudioEvidence(gateway, config, {
    key: track.objectKey,
    name: track.fileName,
    sizeBytes: track.sizeBytes,
  })
  return ownLyrics('tags', evidence.lyrics)
}

async function readRecording(deps: LibraryDeps, recordingKey: string | null): Promise<TrackLyrics | null> {
  const recording = recordingKey ? parseMusicBrainzMediaKey(recordingKey) : null
  if (recording?.resourceType !== 'recording') return null
  return deps.recordingLyrics.lyrics(recording.mbid)
}
