import { MetadataBusyError } from '@server/kernel/errors'
import { airMetaIdOf } from '@shared/media-key'
import { artistReleaseKind } from '@shared/music-releases'
import type { MusicArtistDetails, MusicArtistRelease } from '@shared/types/metadata'
import { MusicProviderError } from '../ports'
import { enabledAddons } from './addon-state'
import type { Deps } from './deps'
import { resolveMusicLanguage } from './sources'

export async function getMusicArtistPage(deps: Deps, mediaKey: string, userId?: string): Promise<MusicArtistDetails> {
  const id = airMetaIdOf(mediaKey, 'artist')
  if (!id) throw new MusicProviderError('Invalid artist identifier', 400, 'MUSIC_DETAIL_FAILED')
  const [artist, addons] = await Promise.all([
    resolveMusicLanguage(deps, userId).then((language) => deps.musicDetail.artist(id, language)),
    enabledAddons(deps),
  ])
  const [discography, similarArtists, topTracks] = await Promise.all([
    deps.artistAlbums.read(artist.id),
    deps.musicDetail.similar(artist.id).catch(leaveOut),
    deps.musicDetail.topTracks(artist.id).catch(leaveOut),
  ])
  const fanart = Boolean(addons.targets.fanart)
  const releases = discography.albums
  return {
    ...artist,
    photoUrl: artist.imageSource !== 'fanart' || fanart ? artist.photoUrl : null,
    backgroundUrl: fanart ? artist.backgroundUrl : null,
    albums: releases,
    essentialAlbums: essentialAlbums(releases),
    similarArtists,
    topTracks,
  }
}

function leaveOut(error: unknown): never[] {
  if (error instanceof MetadataBusyError) throw error
  return []
}

export function essentialAlbums(releases: MusicArtistRelease[]): MusicArtistRelease[] {
  return releases
    .filter((release) => artistReleaseKind(release) === 'album' && release.listenCount !== null)
    .sort((a, b) => (b.listenCount ?? 0) - (a.listenCount ?? 0))
    .slice(0, 6)
}
