import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { type DownloadRecord, IndexerSearchError, songSearchPlan } from '@server/modules/acquisition'
import { identifySourceSong } from '@server/modules/library'
import { askOnce, creditNames, readMusicAlbum, readMusicRecording } from '@server/modules/metadata'
import { airMetaIdOf, airMetaKey } from '@shared/media-key'
import type { FulfilmentMessage } from '@shared/types/requests'
import { ACTIVE_DOWNLOAD } from './kinds/fetch'
import type { Found, FulfilmentOutcome, FulfilmentRun, RequestKindDeps, WantedSong } from './kinds/kind'

type Deps = RequestKindDeps

const SONGS_PER_RUN = 10
const SONG_SEARCHES_PER_RUN = 20
const SONG_PROGRESS_CHECK_MS = 30 * 60 * 1000

export async function fulfilSongRequest(run: FulfilmentRun): Promise<FulfilmentOutcome> {
  const { deps, request, now, interval } = run
  if (!request.sourceTrackId && !airMetaIdOf(request.mediaKey, 'song')) return { kind: 'skipped' }
  if (request.fulfilmentMessage === 'filing-failed') return { kind: 'skipped' }
  const [newest] = await run.downloads()
  if (
    newest &&
    (ACTIVE_DOWNLOAD.has(newest.status) || (newest.status === 'completed' && request.lastSearchedAt !== null))
  ) {
    await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
    return { kind: 'skipped' }
  }
  let song: WantedSong | null | 'busy'
  try {
    song = await wantedSong(deps, request.mediaKey, request.sourceTrackId)
  } catch (error) {
    if (error instanceof MetadataBusyError || error instanceof MetadataPendingError) {
      if (!request.sourceTrackId) return later(run)
      await run.note({
        fulfilment: null,
        fulfilmentMessage: null,
        lastSearchedAt: now,
        nextSearchAt: now + error.retryAfterSeconds * 1000,
      })
    }
    throw error
  }
  if (song === 'busy') return later(run)
  const plan = song && songSearchPlan(song)
  if (!plan) return wait(run, 'no-release', now + interval)
  return run.take(await run.search(plan))
}

async function wantedSong(deps: Deps, songKey: string, sourceTrackId?: string): Promise<WantedSong | null | 'busy'> {
  if (sourceTrackId) {
    const track = await deps.songsRepo.get(sourceTrackId)
    if (track) {
      const identity = await identifySourceSong(deps, track)
      if (!identity) return null
      return {
        songKey: identity.songKey,
        albumKey: identity.albumKey,
        title: track.title,
        artists: track.artists,
        lengthMs: track.durationMs,
        disambiguation: null,
      }
    }
  }
  if (!airMetaIdOf(songKey, 'song')) return null
  const recording = await askOnce(() => readMusicRecording(deps, songKey))
  if (!recording) return 'busy'
  if (!recording.album) return null
  return {
    songKey,
    albumKey: recording.album.mediaKey,
    title: recording.title,
    artists: creditNames(recording.artists),
    lengthMs: recording.durationMs,
    disambiguation: recording.disambiguation ?? null,
  }
}

export function isSongDownload(download: DownloadRecord): boolean {
  return download.resourceKind === 'music_track' || Boolean(download.spec.songKey)
}

export function fillingSongBySong(downloads: readonly DownloadRecord[]): boolean {
  return downloads.some((download) => isSongDownload(download) || download.status === 'completed')
}

export async function fulfilAlbumSongBySong(
  run: FulfilmentRun,
  heldTracks?: readonly { songKey: string | null }[],
): Promise<FulfilmentOutcome> {
  const { deps, request, now, interval } = run
  const album = await askOnce(() => readMusicAlbum(deps, request.mediaKey))
  if (!album) return later(run)
  const albumKey = airMetaKey('album', album.albumId)
  const albumArtists = creditNames(album.artists)
  const songs: WantedSong[] = album.media.flatMap((medium) =>
    medium.tracks.flatMap((track) =>
      track.songKey
        ? [
            {
              songKey: track.songKey,
              albumKey,
              title: track.title,
              artists: track.artists?.length ? creditNames(track.artists) : albumArtists,
              lengthMs: track.lengthMs,
              disambiguation: null,
            },
          ]
        : [],
    ),
  )
  if (songs.length === 0) return wait(run, 'no-release', now + interval)
  const held = new Set(
    (heldTracks ?? (await deps.musicLibraryRepo.listTracks(albumKey))).flatMap((row) =>
      row.songKey ? [row.songKey] : [],
    ),
  )
  const coming = await comingSongs(deps, await run.downloads())
  const missing = songs.filter((song) => !held.has(song.songKey))
  if (missing.length === 0) {
    if (await run.completeIfHeld()) return { kind: 'skipped' }
    return wait(run, 'no-release', now + interval)
  }
  const started: string[] = []
  let unserved = 0
  const pending = missing.filter((item) => !coming.has(item.songKey))
  const offset = pending.length > 0 ? Math.floor(now / SONG_PROGRESS_CHECK_MS) % pending.length : 0
  const rotated = [...pending.slice(offset), ...pending.slice(0, offset)]
  for (const song of rotated.slice(0, SONG_SEARCHES_PER_RUN)) {
    if (started.length >= SONGS_PER_RUN) break
    const plan = songSearchPlan(song)
    if (!plan) continue
    let found: Found
    try {
      found = await run.search(plan)
    } catch (error) {
      if (error instanceof IndexerSearchError && started.length > 0) break
      throw error
    }
    if (!found.outcome.choice) {
      unserved += 1
      continue
    }
    const download = await run.start(found, `song:${airMetaIdOf(song.songKey, 'song')}:${now}`)
    started.push(download.id)
  }
  if (started.length === 0 && coming.size === 0) return wait(run, 'no-release', now + interval)
  const stuck = unserved > 0 && started.length === 0
  await run.note({
    fulfilment: stuck ? 'waiting' : null,
    fulfilmentMessage: stuck ? 'no-release' : null,
    lastSearchedAt: now,
    nextSearchAt: now + SONG_PROGRESS_CHECK_MS,
  })
  return started.length > 0 ? { kind: 'started', downloadIds: started } : { kind: 'skipped' }
}

async function comingSongs(deps: Deps, downloads: readonly DownloadRecord[]): Promise<Set<string>> {
  const coming = new Set<string>()
  for (const download of downloads) {
    if (!ACTIVE_DOWNLOAD.has(download.status)) continue
    if (download.spec.songKey) coming.add(download.spec.songKey)
    if (download.resourceKind !== 'music_track') continue
    const track = await deps.songsRepo.findByMediaKey(download.resourceKey)
    if (track?.identity.songKey) coming.add(track.identity.songKey)
  }
  return coming
}

async function later(run: FulfilmentRun): Promise<FulfilmentOutcome> {
  const { request, now } = run
  await run.note({
    fulfilment: request.fulfilment,
    fulfilmentMessage: request.fulfilmentMessage,
    lastSearchedAt: now,
    nextSearchAt: now + SONG_PROGRESS_CHECK_MS,
  })
  return { kind: 'skipped' }
}

async function wait(run: FulfilmentRun, message: FulfilmentMessage, nextSearchAt: number): Promise<FulfilmentOutcome> {
  await run.note({ fulfilment: 'waiting', fulfilmentMessage: message, lastSearchedAt: run.now, nextSearchAt })
  return { kind: 'waiting', message }
}
