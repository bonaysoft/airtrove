import { airMetaIdOf, parseEditionKey } from '@shared/media-key'
import { type Metadata, MusicProviderError } from '../ports'

export type MusicReadDeps = Pick<Metadata, 'musicDetail'>

export function readMusicAlbum(deps: MusicReadDeps, mediaKey: string) {
  const album = airMetaIdOf(mediaKey, 'album')
  if (album) return deps.musicDetail.album(album)
  const edition = parseEditionKey(mediaKey)
  if (edition) return deps.musicDetail.album(edition, true)
  throw new MusicProviderError('Invalid album identifier', 400, 'MUSIC_DETAIL_FAILED')
}

export function readMusicRecording(deps: MusicReadDeps, mediaKey: string) {
  const song = airMetaIdOf(mediaKey, 'song')
  if (!song) throw new MusicProviderError('Invalid recording identifier', 400, 'MUSIC_DETAIL_FAILED')
  return deps.musicDetail.recording(song)
}
