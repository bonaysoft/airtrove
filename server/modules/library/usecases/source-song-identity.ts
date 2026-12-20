import { DEFAULT_METADATA_RETRY_AFTER_SECONDS, MetadataPendingError } from '@server/kernel/errors'
import {
  askOnce,
  type Metadata,
  MUSIC_CATALOG_SOURCES,
  type MusicCatalogSource,
  readMusicRecording,
} from '@server/modules/metadata'
import { defineEvent, type Events } from '@server/modules/platform'
import { airMetaKey } from '@shared/media-key'
import type { SongIdentity, SongRecord, SongsRepo } from '../ports'

export const songMerged = defineEvent<{ fromItemId: string; toItemId: string }>('song.merged')

export async function identifySong(
  deps: { songsRepo: SongsRepo; events: Events },
  itemId: string,
  identity: SongIdentity,
): Promise<string> {
  const identified = await deps.songsRepo.identify(itemId, identity, Date.now())
  if (identified.mergedFrom) {
    await deps.events.publish(songMerged({ fromItemId: identified.mergedFrom, toItemId: identified.itemId }))
  }
  return identified.itemId
}

export async function joinSongAliases(
  deps: Pick<Metadata, 'musicDetail'> & { songsRepo: SongsRepo; events: Events },
  itemId: string,
  identity: SongIdentity,
): Promise<string> {
  const answer = await askOnce(() => readMusicRecording(deps, identity.songKey))
  if (!answer || (answer.mediaKey === identity.songKey && answer.idAliases.length === 0)) return itemId
  return identifySong(deps, itemId, { ...identity, songKey: answer.mediaKey, songAliases: answer.idAliases })
}

export async function keepSongOfMovedFile(
  deps: Pick<Metadata, 'musicDetail'> & { songsRepo: SongsRepo; events: Events },
  move: { fromItemId: string; toItemId: string },
): Promise<void> {
  const [from, to] = await Promise.all([deps.songsRepo.get(move.fromItemId), deps.songsRepo.get(move.toItemId)])
  const { songKey, albumKey } = to?.identity ?? {}
  if (!from?.identity.songKey || from.identity.songKey === songKey || !songKey || !albumKey) return
  await joinSongAliases(deps, move.fromItemId, { songKey, albumKey })
}

export async function identifySourceSong(
  deps: Pick<Metadata, 'musicIds'> & { songsRepo: SongsRepo; events: Events },
  track: SongRecord,
): Promise<SongIdentity | null> {
  const { songKey, albumKey } = track.identity
  if (songKey && albumKey) return { songKey, albumKey }
  const { source } = track
  const catalogSource = MUSIC_CATALOG_SOURCES.find((name): name is MusicCatalogSource => name === source?.provider)
  if (!source || !catalogSource || !deps.musicIds) return null
  const answer = await deps.musicIds.get({ source: catalogSource, type: 'track', id: source.externalId })
  if (!answer?.airmeta?.song || !answer.airmeta.album)
    throw new MetadataPendingError(DEFAULT_METADATA_RETRY_AFTER_SECONDS)
  const identity = {
    songKey: airMetaKey('song', answer.airmeta.song),
    albumKey: airMetaKey('album', answer.airmeta.album),
  }
  await identifySong(deps, track.id, identity)
  return identity
}
