import type { createDb } from '@server/db/client'
import type { PluginRegistry, StorageRegistry } from '@tftt/airfin-core'
import type { Library } from './index'
import { createBookLibraryRepo } from './repos/books'
import { createLibraryCatalog } from './repos/catalog'
import { createCatalogEntries } from './repos/catalog-entries'
import { createEmbeddedTracksRepo } from './repos/embedded-tracks'
import { createFetchedSubtitlesRepo } from './repos/fetched-subtitles'
import { createItemCardsRepo } from './repos/item-cards'
import { createTrackLyricsRepo } from './repos/media-file-lyrics'
import { createMediaSegmentsGateway } from './repos/media-segments'
import { createMusicLibraryRepo } from './repos/music'
import { scannedFiles } from './repos/scanned-files'
import { createSongsRepo } from './repos/songs'
import { createSubtitlesRepo } from './repos/subtitles'
import { createUnidentifiedFilesRepo } from './repos/unidentified-files'
import { createLibraryVideoItems, createMediaFilesRepo } from './repos/video'

export {
  createJellyfinAuth,
  createJellyfinDisplayPath,
  createJellyfinLyrics,
  createJellyfinMusicGenres,
  createJellyfinPlayTargetFetch,
  createJellyfinStorageRegistry,
} from './gateways/jellyfin'
export { LIBRARIES } from './repos/catalog'

export function createLibrary(
  db: ReturnType<typeof createDb>,
  plugins: PluginRegistry,
  storage?: StorageRegistry,
): Library {
  return {
    libraryCatalog: createLibraryCatalog(db, storage),
    libraryVideoItems: createLibraryVideoItems(db),
    itemCards: createItemCardsRepo(db),
    scannedFiles,
    mediaFilesRepo: createMediaFilesRepo(db),
    musicLibraryRepo: createMusicLibraryRepo(db),
    bookLibraryRepo: createBookLibraryRepo(db),
    songsRepo: createSongsRepo(db),
    catalogEntries: createCatalogEntries(db),
    mediaSegments: createMediaSegmentsGateway(db, plugins),
    subtitlesRepo: createSubtitlesRepo(db),
    fetchedSubtitlesRepo: createFetchedSubtitlesRepo(db),
    unidentifiedFilesRepo: createUnidentifiedFilesRepo(db),
    trackLyricsRepo: createTrackLyricsRepo(db),
    embeddedTracksRepo: createEmbeddedTracksRepo(db),
  }
}
export { openAiCompatibleTranslator } from './gateways/subtitle-translator'
export { createSubtitleProviders } from './providers/subtitle-sources'

export { dueSubtitleSearches, unlinkedSubtitles } from './repos/fetched-subtitles'
