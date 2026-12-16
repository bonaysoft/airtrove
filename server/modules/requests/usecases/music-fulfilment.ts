import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { type DownloadRecord, isMusicSourceBusy } from '@server/modules/acquisition'
import { askOnce, creditNames, readMusicAlbum, readMusicRecording } from '@server/modules/metadata'
import { airMetaIdOf, airMetaKey } from '@shared/media-key'
import type { FulfilmentMessage } from '@shared/types/requests'
import { ACTIVE_DOWNLOAD } from './kinds/fetch'
import type { FulfilmentOutcome, FulfilmentRun, RequestKindDeps, WantedSong } from './kinds/kind'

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
  const song = await wantedSong(deps, request.mediaKey, request.sourceTrackId)
  if (song === 'busy') return later(run)
  if (!song) return wait(run, 'no-release', now + interval)
  let download: DownloadRecord | null
  try {
    download = await run.startSong(
      song,
      `request:${request.id}:${request.sourceTrackId ? (newest?.id ?? 'first') : now}`,
    )
  } catch (error) {
    if (isMusicSourceBusy(error)) {
      if (request.sourceTrackId && (await run.completeIfHeld())) return { kind: 'skipped' }
      return retrySources(run)
    }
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
  if (!download) {
    if (request.sourceTrackId && (await run.completeIfHeld())) return { kind: 'skipped' }
    return wait(run, 'no-release', now + interval)
  }
  await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
  return { kind: 'started', downloadIds: [download.id] }
}

async function wantedSong(deps: Deps, songKey: string, sourceTrackId?: string): Promise<WantedSong | null | 'busy'> {
  if (sourceTrackId) {
    const track = await deps.songsRepo.get(sourceTrackId)
    if (track) {
      return {
        songKey: track.mediaKey,
        albumKey: track.identity.albumKey,
        ...(track.source
          ? { originalTrack: { platform: track.source.provider, trackId: track.source.externalId } }
          : {}),
        albumTitle: track.album?.title ?? null,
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
    albumTitle: recording.album.title,
    title: recording.title,
    artists: creditNames(recording.artists),
    lengthMs: recording.durationMs,
    disambiguation: recording.disambiguation ?? null,
  }
}

export function fillingSongBySong(downloads: readonly DownloadRecord[]): boolean {
  return downloads.some((download) => download.resourceKind === 'music_track' || download.status === 'completed')
}

export async function fulfilAlbumFromSources(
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
              albumTitle: album.title,
              musicbrainzReleaseGroup: album.musicbrainzReleaseGroup,
              releaseMbid: album.releaseMbid,
              title: track.title,
              artists: albumArtists,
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
    let download: DownloadRecord | null
    try {
      download = await run.startSong(song, `request:${request.id}:song:${airMetaIdOf(song.songKey, 'song')}:${now}`)
    } catch (error) {
      if (isMusicSourceBusy(error)) {
        if (started.length === 0) return retrySources(run)
        break
      }
      if (error instanceof MetadataBusyError) {
        unserved += 1
        continue
      }
      throw error
    }
    if (download) started.push(download.id)
    else unserved += 1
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
    if (download.resourceKind !== 'music_track' || !ACTIVE_DOWNLOAD.has(download.status)) continue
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

async function retrySources(run: FulfilmentRun): Promise<FulfilmentOutcome> {
  await run.note({
    fulfilment: null,
    fulfilmentMessage: null,
    lastSearchedAt: run.now,
    nextSearchAt: run.now + SONG_PROGRESS_CHECK_MS,
  })
  return { kind: 'skipped' }
}

async function wait(run: FulfilmentRun, message: FulfilmentMessage, nextSearchAt: number): Promise<FulfilmentOutcome> {
  await run.note({ fulfilment: 'waiting', fulfilmentMessage: message, lastSearchedAt: run.now, nextSearchAt })
  return { kind: 'waiting', message }
}
