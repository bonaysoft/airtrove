import { MetadataBusyError } from '@server/kernel/errors'
import { isStudioAlbumOrEp } from '@shared/music-releases'
import type { MusicAlbumDetails } from '@shared/types/metadata'
import type { Deps } from './deps'

export async function readRelatedMusicAlbums(deps: Deps, album: MusicAlbumDetails) {
  const artistId = album.artists.find((artist) => artist.id)?.id
  if (!artistId || !deps.artistAlbums) return []
  try {
    const result = await deps.artistAlbums.read(artistId)
    return result.albums
      .filter(
        (item) => isStudioAlbumOrEp(item) && item.albumId !== album.albumId && !album.idAliases.includes(item.albumId),
      )
      .slice(0, 12)
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
    return []
  }
}
