import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import type { BookPlace, CardDetails, CatalogEntry, MarkedWorkType, SongRecord } from '@server/modules/library'
import type { SourceTarget } from '@server/modules/metadata'
import type { BookAnnotationColor, PlaylistKind, PlaylistOrder, PlaylistTitle } from '@shared/types/shelf'

export interface CollectionsRebuild {
  reconcile(source: SourceTarget | null, options: { onlyWhenChanged: boolean }): Promise<boolean>
}

export interface BookAnnotationRecord {
  id: string
  userId: string
  fileId: string
  location: string
  quote: string
  color: BookAnnotationColor
  note: string | null
  chapter: string | null
  createdAt: number
  updatedAt: number
}

export interface BookAnnotationsRepo {
  list(userId: string, fileId: string, window: PageWindow): Promise<PageOf<BookAnnotationRecord>>
  get(userId: string, id: string): Promise<BookAnnotationRecord | null>
  create(record: BookAnnotationRecord): Promise<void>
  update(record: BookAnnotationRecord): Promise<void>
  delete(userId: string, id: string, now: number): Promise<boolean>
}

export interface CollectionRecord {
  id: string
  name: string
  overview: string | null
  source: string
  tmdbCollectionId: number | null
  posterPath: string | null
  backdropPath: string | null
}

export interface CollectionsRepo {
  list(): Promise<Array<CollectionRecord & { itemCount: number }>>
  firstEntries(listIds: readonly string[], limit: number): Promise<Map<string, CatalogEntry[]>>
  get(id: string): Promise<(CollectionRecord & { entries: CatalogEntry[] }) | null>
  findByTmdbCollection(tmdbCollectionId: number): Promise<CollectionRecord | null>
}

export interface PlaylistRecord {
  id: string
  name: string
  ownerUserId: string | null
  coverUrl: string | null
  createdAt: string
  updatedAt: string
}

export interface PlaylistEntryRecord {
  entryId: string
  item: CatalogEntry
}

export interface PlaylistFilter {
  kind: PlaylistKind
  orderBy: PlaylistOrder
}

export interface PlaylistsRepo {
  listVisible(
    userId: string,
    filter: PlaylistFilter,
    window: PageWindow,
  ): Promise<{ items: Array<PlaylistRecord & { entries: PlaylistEntryRecord[] }>; total: number }>
  get(id: string): Promise<(PlaylistRecord & { entries: PlaylistEntryRecord[] }) | null>
  create(input: { ownerUserId: string; name: string; itemIds: string[] }): Promise<PlaylistRecord>
  delete(id: string): Promise<void>
  append(id: string, itemIds: string[]): Promise<void>
  removeEntry(id: string, entryId: string): Promise<boolean>
  reorder(id: string, entryIds: string[]): Promise<void>
  rename(id: string, name: string): Promise<void>
  setCover(id: string, coverUrl: string | null): Promise<void>
  listIds(): Promise<string[]>
  replace(id: string, itemIds: readonly string[]): Promise<void>
  songs(id: string): Promise<PlaylistSong[]>
  holdsSong(userId: string, itemId: string): Promise<boolean>
  findTitleItems(title: PlaylistTitle): Promise<string[]>
}

export interface PlaylistSong {
  entryId: string
  song: SongRecord
  addedAt: number
}

export type PlayTitle =
  | { kind: 'movie'; tmdbId: number }
  | { kind: 'episode'; tmdbId: number; seasonNumber: number; episodeNumber: number }

export interface PlayCatalogItem {
  id: string
  runtimeTicks: number | null
}

export interface PlayStateRecord {
  itemId: string
  positionTicks: number
  isPlayed: boolean
  playCount: number
  lastPlayedAt: string | null
  updatedAt: string
}

export interface PlayCatalogEpisode extends PlayCatalogItem {
  seasonNumber: number
  episodeNumber: number
}

export interface InProgressRecord {
  kind: 'movie' | 'episode'
  tmdbId: number
  seasonNumber: number | null
  episodeNumber: number | null
  title: string
  episodeTitle: string | null
  backdropPath: string | null
  posterPath: string | null
  stillPath: string | null
  positionTicks: number
  isPlayed: boolean
  runtimeTicks: number | null
  lastPlayedAt: string
}

export interface PlayStateRepo {
  findItem(title: PlayTitle): Promise<PlayCatalogItem | null>
  listTitleItemIds(kind: 'movie' | 'tv', tmdbId: number): Promise<string[]>
  listSeriesEpisodes(tmdbId: number): Promise<PlayCatalogEpisode[]>
  listStates(userId: string, itemIds: readonly string[]): Promise<PlayStateRecord[]>
  saveStates(userId: string, states: readonly PlayStateRecord[]): Promise<void>
  listInProgress(userId: string, limit: number): Promise<InProgressRecord[]>
  countPlayedSince(userId: string, since: number): Promise<number>
}

export interface MarkedWork {
  itemId: string
  type: MarkedWorkType
  mediaKey: string
  title: string
  year: number | null
  posterPath: string | null
  tmdbId: number | null
  creators: string[]
  details: CardDetails
  communityRating: number | null
  held: boolean
  favoritedAt: number | null
  playedAt: number | null
  updatedAt: number
}

export interface MarkedWorksFilter {
  types: readonly MarkedWorkType[]
  status: 'all' | 'saved' | 'unwatched' | 'watched'
  onlyHeld?: boolean
  orderBy?: 'savedAt desc' | 'savedAt asc' | 'watchedAt desc' | 'watchedAt asc'
}

export interface ItemMark {
  favoritedAt: number | null
  playedAt: number | null
  updatedAt: number
}

export interface MemberStateRepo {
  listMarked(
    userId: string,
    filter: MarkedWorksFilter,
    page: { offset: number; limit: number } | null,
  ): Promise<{ rows: MarkedWork[]; total: number }>
  marksOf(userId: string, itemIds: readonly string[]): Promise<Map<string, ItemMark>>
  setFavorite(userId: string, itemId: string, favoritedAt: number | null, now: number): Promise<void>
  favoriteSongs(
    userId: string,
    window: PageWindow | null,
  ): Promise<{ rows: Array<{ itemId: string; favoritedAt: number }>; total: number }>
  listMarkedTitles(): Promise<Array<{ kind: 'movie' | 'tv'; tmdbId: number }>>
  placesOf(userId: string, itemIds: readonly string[]): Promise<Map<string, BookPlace & { updatedAt: number }>>
  savePlace(userId: string, itemId: string, place: BookPlace, finished: boolean, now: number): Promise<void>
}

export interface MemberRowsRepo {
  keptItems(itemIds: readonly string[]): Promise<Set<string>>
  deleteMember(userId: string): Promise<void>
  moveItem(fromItemId: string, toItemId: string, now: number): Promise<void>
}

export interface ListedSongsRepo {
  listListed(provider: string, after: string | null, limit: number): Promise<SongRecord[]>
}

export interface DueAlbumCover {
  itemId: string
  albumKey: string
}

export interface AlbumCoversRepo {
  listDue(due: { retryBefore: number; refreshBefore: number }, limit: number): Promise<DueAlbumCover[]>
}

export interface CoverCollage {
  addressOf(listId: string, sources: readonly string[]): Promise<string | null>
  isAddressOf(url: string, listId: string): boolean
  compose(sources: readonly string[]): Promise<Response | null>
}

export interface Shelf {
  memberStateRepo: MemberStateRepo
  playStateRepo: PlayStateRepo
  bookAnnotationsRepo: BookAnnotationsRepo
  listedSongsRepo: ListedSongsRepo
  playlistsRepo: PlaylistsRepo
  collectionsRepo: CollectionsRepo
  collectionsRebuild: CollectionsRebuild
  albumCoversRepo: AlbumCoversRepo
  memberRowsRepo: MemberRowsRepo
  coverCollage: CoverCollage
}
