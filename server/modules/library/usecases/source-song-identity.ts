import { DEFAULT_METADATA_RETRY_AFTER_SECONDS, MetadataPendingError } from '@server/kernel/errors'
import { type Metadata, MUSIC_CATALOG_SOURCES, type MusicCatalogSource } from '@server/modules/metadata'
import { airMetaKey } from '@shared/media-key'
import type { SongIdentity, SongRecord, SongsRepo } from '../ports'

export async function identifySourceSong(
  deps: Pick<Metadata, 'musicIds'> & { songsRepo: SongsRepo },
  track: SongRecord,
): Promise<SongIdentity | null> {
  const { songKey, albumKey } = track.identity
  if (songKey && albumKey) return { songKey, albumKey }
  const source = MUSIC_CATALOG_SOURCES.find((name): name is MusicCatalogSource => name === track.provider)
  if (!source || !deps.musicIds) return null
  const answer = await deps.musicIds.get({ source, type: 'track', id: track.externalId })
  if (!answer?.airmeta?.song || !answer.airmeta.album)
    throw new MetadataPendingError(DEFAULT_METADATA_RETRY_AFTER_SECONDS)
  const identity = {
    songKey: airMetaKey('song', answer.airmeta.song),
    albumKey: airMetaKey('album', answer.airmeta.album),
  }
  await deps.songsRepo.identify(track.id, identity, Date.now())
  return identity
}
