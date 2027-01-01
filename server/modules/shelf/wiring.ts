import type { createDb } from '@server/db/client'
import type { Library } from '@server/modules/library'
import type { PluginRegistry } from '@tftt/airfin-core'
import { createCoverCollage } from './gateways/cover-collage'
import type { Shelf } from './index'
import { createMusicArtworkRepo } from './repos/album-covers'
import { createBookAnnotationsRepo } from './repos/book-annotations'
import { createCollectionsRepo } from './repos/collections'
import { createCollectionsRebuild } from './repos/collections-rebuild'
import { createListedSongsRepo } from './repos/listed-songs'
import { createMemberRowsRepo } from './repos/member-rows'
import { createMemberStateRepo } from './repos/member-state'
import { createPlayStateRepo } from './repos/play-state'
import { createPlaylistsRepo } from './repos/playlists'

export function createShelf(
  db: ReturnType<typeof createDb>,
  library: Pick<Library, 'songsRepo' | 'catalogEntries'>,
  fetchFn: typeof fetch | undefined,
  plugins: PluginRegistry,
  collage: { images: ImagesBinding | undefined; origin: string | undefined },
): Shelf {
  return {
    memberStateRepo: createMemberStateRepo(db),
    playStateRepo: createPlayStateRepo(db),
    bookAnnotationsRepo: createBookAnnotationsRepo(db),
    listedSongsRepo: createListedSongsRepo(db, library.songsRepo),
    playlistsRepo: createPlaylistsRepo(db, library.catalogEntries, library.songsRepo),
    collectionsRepo: createCollectionsRepo(db, library.catalogEntries),
    collectionsRebuild: createCollectionsRebuild(db, plugins, fetchFn),
    musicArtworkRepo: createMusicArtworkRepo(db),
    memberRowsRepo: createMemberRowsRepo(db),
    coverCollage: createCoverCollage(collage),
  }
}

export { pendingArtwork } from './repos/album-covers'
export { changedCatalog } from './repos/collections-rebuild'
