import type { HealthStatus, MediaKind } from '@shared/types/common'
import type { LyricsSource, TrackLyrics } from '@shared/types/library'
import type {
  BookDetails,
  BookEditionSummary,
  CalendarRange,
  CatalogName,
  MediaChartPage,
  MediaCollection,
  MediaDetails,
  MediaDiscoverInput,
  MediaDiscoverPage,
  MediaExternalIds,
  MediaExternalRating,
  MediaGenre,
  MediaPersonCredits,
  MediaSearchItem,
  MediaSeasonDetails,
  MediaSeasonSummary,
  MediaSourceInput,
  MediaSourceKind,
  MetadataAddonId,
  MusicAlbumDetails,
  MusicAlbumSearchItem,
  MusicArtistDetails,
  MusicArtistSearchItem,
  MusicChartItem,
  MusicDiscoveryRange,
  MusicExternalId,
  MusicIdType,
  MusicRecordingDetails,
  MusicReleaseSummary,
  MusicSongSearchItem,
  PersonSearchItem,
  ResourcePage,
  SubtitleSourceId,
} from '@shared/types/metadata'
import { MUSIC_ID_SOURCES } from '@shared/types/metadata'
import type { MediaSchedule } from './domain/calendar'

export interface MediaSourceRecord {
  id: string
  description: string | null
  kind: MediaSourceKind
  credentials: Record<string, string>
  options: Record<string, string>
  enabled: boolean
  healthStatus: HealthStatus
  healthMessage: string | null
  healthCheckedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface SourceHealthPatch {
  status: 'online' | 'offline'
  message: string
  checkedAt: string
}

export interface MediaSourcesRepo {
  list(): Promise<MediaSourceRecord[]>
  get(id: string): Promise<MediaSourceRecord | null>
  findEnabled(kind: MediaSourceKind): Promise<MediaSourceRecord | null>
  create(input: MediaSourceInput): Promise<MediaSourceRecord>
  update(id: string, input: MediaSourceInput, expectedUpdatedAt: string): Promise<MediaSourceRecord | null>
  delete(id: string, expectedUpdatedAt: string): Promise<boolean>
  setHealth(id: string, health: SourceHealthPatch): Promise<MediaSourceRecord | null>
}

export interface MetadataAddonRecord {
  id: MetadataAddonId
  enabled: boolean
  apiKey: string | null
  updatedAt: string | null
}

export interface MetadataSettingsRepo {
  listAddons(): Promise<MetadataAddonRecord[]>
  saveAddon(id: MetadataAddonId, input: { enabled: boolean; apiKey: string | null }): Promise<MetadataAddonRecord>
}

export type FanartTitle = { kind: 'movie'; tmdbId: number } | { kind: 'tv'; tvdbId: string }

export interface BangumiSubject {
  id: number
  name: string
  nameCn: string | null
  score: number | null
  imageUrl: string | null
  aliases?: string[]
  releaseYear?: number
}

export interface AddonTarget {
  baseUrl: string
  apiKey: string | null
}

export interface BangumiTarget {
  baseUrl: string
  viaAirMeta: boolean
}

export interface MetadataAddonsProvider {
  omdbRatings(target: AddonTarget, imdbId: string): Promise<{ title: string | null; ratings: MediaExternalRating[] }>
  fanartLogo(target: AddonTarget, title: FanartTitle, language: string | null): Promise<string | null>
  mdblistRatings(
    target: AddonTarget,
    kind: 'movie' | 'show',
    imdbId: string,
  ): Promise<{ title: string | null; ratings: MediaExternalRating[] }>
  bangumiSearch(
    target: BangumiTarget,
    name: string,
    releaseYear?: string | number | null,
  ): Promise<BangumiSubject | null>
  bangumiSubject(target: BangumiTarget, id: number): Promise<BangumiSubject>
}

export interface AirTimeProvider {
  airTimes(baseUrl: string, ids: { tvdb: number | null; imdb: string | null }): Promise<Map<string, string>>
}

export interface AnimeAiring {
  date: string
  sameDayBefore: number
}

export interface AnimeSeries {
  titles: string[]
  airings: Map<number, AnimeAiring>
}

export interface AnimeEpisodeProvider {
  series(baseUrl: string, tmdbId: number): Promise<AnimeSeries | null>
  airing(baseUrl: string, tmdbId: number, absoluteNumber: number): Promise<AnimeAiring | null>
  airings(baseUrl: string, tmdbId: number): Promise<Map<number, AnimeAiring> | null>
}

export type MetadataProviderId =
  | 'tmdb'
  | 'musicbrainz'
  | 'openlibrary'
  | 'omdb'
  | 'fanart'
  | 'mdblist'
  | 'tvmaze'
  | 'anizip'
  | 'bangumi'
  | 'doubanbook'

export interface SourceTarget {
  baseUrl: string
  signal?: AbortSignal
  auth?: { apiKey: string }
  language: string
  localizedArtwork?: boolean
  originalLanguage?: boolean
}

export interface MetadataReadOptions {
  signal?: AbortSignal
  onBusy?: (retryAfterSeconds: number) => void
  timeoutMs?: number
}

export interface MetadataCloud {
  baseUrl(provider: MetadataProviderId): string | undefined
  providers(options?: MetadataReadOptions): Promise<MetadataProviderId[]>
  batch(reads: MetadataRead[], options?: MetadataReadOptions): Promise<MetadataReadResult[]>
}

export type AirMetaService = 'ids' | 'music'

export interface MetadataRead {
  provider: MetadataProviderId | AirMetaService
  path: string
}

export const MUSIC_CATALOG_SOURCES = [...MUSIC_ID_SOURCES, 'netease', 'qqmusic', 'kuwo', 'kugou'] as const
export type MusicCatalogSource = (typeof MUSIC_CATALOG_SOURCES)[number]

export interface MusicIdQuery {
  source: MusicCatalogSource
  type: MusicIdType
  id: string
  title?: string
  artist?: string
}

export interface MusicIdMatch {
  airmeta: { song: string | null; album: string | null; artist: string | null } | null
  title: string | null
  artist: string | null
}

export interface MusicIdMap {
  get(query: MusicIdQuery): Promise<MusicIdMatch | null>
  match(queries: MusicIdQuery[], options?: MetadataReadOptions): Promise<(MusicIdMatch | null | undefined)[]>
}

export interface FilmIdQuery {
  source: 'douban' | 'letterboxd'
  id: string
}

export interface FilmIdMap {
  /** [spec: imports/match-answered-in-part] [spec: imports/match-source-away] */
  match(queries: FilmIdQuery[], options?: MetadataReadOptions): Promise<(TmdbTitleRef | null | undefined)[]>
}

export interface MetadataReadResult {
  status: number
  body: unknown
  retryAfterSeconds?: number
  unanswered?: true
}

export interface MusicChartPaging {
  page: number
  pageSize: number
  language?: string
}

export interface MusicChartQuery extends MusicChartPaging {
  kind: 'albums' | 'tracks' | 'artists'
  genreId: number
}

export interface MusicChartProvider {
  chart(query: MusicChartQuery): Promise<ResourcePage<MusicChartItem>>
  newReleases(input: MusicChartPaging): Promise<ResourcePage<MusicChartItem>>
}

export interface MusicCountryChartQuery extends MusicChartPaging {
  country: string
  kind: 'albums' | 'songs'
}

export interface MusicCountryChartProvider {
  chart(query: MusicCountryChartQuery): Promise<ResourcePage<MusicChartItem>>
}

export interface SpotifyChartQuery extends MusicChartPaging {
  country: string
}

export interface SpotifyChartProvider {
  chart(query: SpotifyChartQuery): Promise<ResourcePage<MusicChartItem>>
}

export interface ListenBrainzChartProvider {
  chart(
    query: MusicChartPaging & {
      range: MusicDiscoveryRange
      kind: 'albums' | 'tracks'
    },
  ): Promise<ResourcePage<MusicChartItem>>
}

export type ArtworkCheck = { status: 'verified'; url: string } | { status: 'missing' | 'unavailable' }

export type CheckMusicArtwork = (kind: 'artist' | 'album', id: string, current: string | null) => Promise<ArtworkCheck>

export interface MusicDetailProvider {
  album(id: string, edition?: boolean): Promise<MusicAlbumDetails & { degraded: boolean }>
  recording(songId: string): Promise<MusicRecordingDetails>
  artist(artistId: string, language: string): Promise<Omit<MusicArtistDetails, 'albums'>>
  similar(artistId: string): Promise<NonNullable<MusicArtistDetails['similarArtists']>>
  topTracks(artistId: string): Promise<NonNullable<MusicArtistDetails['topTracks']>>
}

export type RecordingLyrics = Omit<TrackLyrics, 'source'> & { source: Exclude<LyricsSource, 'sidecar' | 'tags'> }

export interface RecordingLyricsProvider {
  lyrics(songId: string): Promise<RecordingLyrics | null>
}

export interface ArtistAlbumsProvider {
  read(artistId: string): Promise<{ name?: string; photoUrl: string | null; albums: MusicArtistDetails['albums'] }>
}

export interface MediaProvider {
  search(source: SourceTarget, query: string): Promise<MediaSearchItem[]>
  searchPage(source: SourceTarget, input: { query: string; page: number; kind?: MediaKind }): Promise<MediaDiscoverPage>
  chartPage(
    source: SourceTarget,
    input: { chart: 'trending' | 'popular'; kind?: MediaKind; period?: 'day' | 'week'; page: number },
  ): Promise<MediaChartPage>
  trending(source: SourceTarget): Promise<MediaSearchItem[]>
  popular(source: SourceTarget, kind: MediaKind): Promise<MediaSearchItem[]>
  discover(source: SourceTarget, input: Omit<MediaDiscoverInput, 'language'>): Promise<MediaDiscoverPage>
  genres(source: SourceTarget, kind: MediaKind): Promise<MediaGenre[]>
  summary(source: SourceTarget, kind: MediaKind, id: number): Promise<MediaSearchItem>
  summaries?(
    source: SourceTarget,
    titles: readonly TmdbTitleRef[],
  ): Promise<Array<PromiseSettledResult<MediaSearchItem>>>
  details(source: SourceTarget, kind: MediaKind, id: number, watchRegion: string): Promise<MediaDetailsRead>
  titleExtras(
    source: SourceTarget,
    kind: MediaKind,
    id: number,
    facts?: MediaDetailsCoreFacts,
  ): Promise<TmdbTitleExtras>
  titleFacts(source: SourceTarget, kind: MediaKind, id: number): Promise<MediaDetailsCoreFacts>
  seasons(source: SourceTarget, id: number): Promise<MediaSeasonSummary[]>
  season(source: SourceTarget, id: number, seasonNumber: number): Promise<MediaSeasonDetails>
  personCredits(source: SourceTarget, id: number): Promise<MediaPersonCredits>
  searchPeople(source: SourceTarget, query: string): Promise<PersonSearchItem[]>
  collection(source: SourceTarget, id: number): Promise<TmdbCollection | null>
  watchClickouts(kind: MediaKind, id: number, watchRegion: string): Promise<Record<string, string>>
  schedule(source: SourceTarget, kind: MediaKind, id: number, range: CalendarRange): Promise<MediaSchedule>
  schedules?(
    source: SourceTarget,
    reads: ReadonlyArray<{ kind: MediaKind; id: number; range: CalendarRange }>,
  ): Promise<Array<PromiseSettledResult<MediaSchedule>>>
  romajiTitles?(source: SourceTarget, tmdbId: number): Promise<string[]>
  imdbId(source: SourceTarget, kind: MediaKind, id: number): Promise<string | null>
  findByImdbId(source: SourceTarget, imdbId: string): Promise<ImdbTitle | null>
  list(source: SourceTarget, id: string): Promise<{ name: string; items: TmdbTitleRef[] } | null>
  probe(target: SourceTarget): Promise<void>
}

export interface MediaDetailsCoreFacts {
  kind: MediaKind
  id: number
  title: string
  originalTitle: string
  language: string | null
  originalLanguageCode: string | null
  genres: string[]
  ids: MediaExternalIds
  collectionId: number | null
  directorId: number | null
  logoUrl: string | null
  hasPreferredLogo: boolean
  releaseYear?: string | null
  releases?: MediaSchedule['releases']
}

export interface MediaDetailsRead extends MediaDetails {
  coreFacts?: MediaDetailsCoreFacts
}

export interface TmdbTitleExtras {
  facts: MediaDetailsCoreFacts
  collection: MediaCollection | null
  directorFilms: MediaSearchItem[]
  logoUrl: string | null
}

export interface TmdbCollection {
  id: number
  name: string
  overview: string | null
  posterUrl: string | null
  backdropUrl: string | null
  parts: Array<{ media: MediaSearchItem; releaseDate: string | null }>
}

export class BookProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string = 'BOOK_PROVIDER_FAILED',
  ) {
    super(message)
    this.name = 'BookProviderError'
  }
}

export interface BookProvider {
  details(mediaKey: string): Promise<BookDetails>
  editions(mediaKey: string, page: number, pageSize: number): Promise<ResourcePage<BookEditionSummary>>
}

export interface BookListItem {
  airmetaId: string | null
  work: string | null
  doubanId?: string | null
  doubanIds?: string[]
  title: string
  localizedTitle: string | null
  names?: CatalogName[]
  authors?: {
    airmetaId: string | null
    id: string | null
    name: string | null
    doubanId?: string | null
    names?: CatalogName[]
  }[]
  languages?: string[]
  firstPublishYear: number | null
  coverUrl: string | null
  isbns13: string[]
  isbnCount?: number
}

export interface ComposedBookResponses {
  page: {
    items: BookListItem[]
    pagination: { page: number; pageSize: number; total: number | null; totalPages: number | null }
  }
  work: BookListItem & {
    requestedId: string
    identity?: { aliases: string[] } | null
    degraded: boolean
    degradedSources?: string[]
    originalTitle: string | null
    description: string | null
    subjects: string[]
    thumbnailUrl: string | null
    pages: number | null
    publisher: string | null
    series: string | null
    translators: string[]
    rating: { value: number; count: number; source: 'doubanbook' | 'googlebooks' } | null
    editions: { key: string; title: string; year: number | null; isbn13: string | null; language: string | null }[]
  }
  author: {
    airmetaId: string
    id: string
    name: string
    alternateNames: string[]
    photoUrl: string | null
    birthYear: number | null
    deathYear: number | null
    biography: { summary: string; url: string } | null
  }
}

export interface ComposedBooks {
  read<K extends keyof ComposedBookResponses>(
    kind: K,
    path: string,
    params: URLSearchParams,
    options?: MetadataReadOptions,
  ): Promise<ComposedBookResponses[K]>
}

export class MusicProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message)
    this.name = 'MusicProviderError'
  }
}

export interface MusicSearchInput {
  q?: string
  artist?: string
  artistId?: string
  title?: string
  genre?: string
  releaseType?: 'album' | 'ep' | 'single'
  year?: string
  page: number
  pageSize: number
}

export interface MusicSearchResults<T> {
  items: T[]
  degraded?: boolean
}

export type MusicSearchPage = ResourcePage<MusicAlbumSearchItem> & Pick<MusicSearchResults<never>, 'degraded'>

export interface RecordingEvidence {
  id: string
  externalIds?: MusicExternalId[]
  title: string
  names: string[]
  artists: { name: string; names: string[] }[]
  isrcs: string[]
  durationMs: number | null
  disambiguation: string | null
}
export type RecordingQuery = { isrc: string } | { title: string; artist: string }

export interface ComposedMusicSearch {
  recordings?(
    query: RecordingQuery,
    page: number,
    options?: MetadataReadOptions,
  ): Promise<{ items: RecordingEvidence[]; total: number; totalPages: number }>
  albums(input: MusicSearchInput, options?: MetadataReadOptions): Promise<MusicSearchPage>
  artists(q: string, options?: MetadataReadOptions): Promise<MusicSearchResults<MusicArtistSearchItem>>
  songs(q: string, options?: MetadataReadOptions): Promise<MusicSearchResults<MusicSongSearchItem>>
}

export interface MusicSearchBatch {
  albums(inputs: readonly MusicSearchInput[], options?: MetadataReadOptions): Promise<(MusicSearchPage | null)[]>
  artists(
    names: readonly string[],
    options?: MetadataReadOptions,
  ): Promise<(MusicSearchResults<MusicArtistSearchItem> | null)[]>
}

export interface MultiSearchInput {
  q: string
  pageSize: number
  language?: string
  exclude?: readonly string[]
}

export interface MultiSearchResult {
  albums: MusicSearchResults<MusicAlbumSearchItem>
  artists: MusicSearchResults<MusicArtistSearchItem>
  songs: MusicSearchResults<MusicSongSearchItem>
  books: ComposedBookResponses['page'] & { degraded?: boolean }
  degraded: boolean
}

export interface ComposedMultiSearch {
  search(input: MultiSearchInput, options?: MetadataReadOptions): Promise<MultiSearchResult>
}

export interface MusicProvider {
  editions(mediaKey: string, page: number, pageSize: number): Promise<ResourcePage<MusicReleaseSummary>>
  match(input: {
    title: string
    artist: string | null
    album: string | null
    durationMs: number | null
  }): Promise<{ song: string; album: string } | null>
}

export interface ImdbTitle {
  kind: MediaKind
  tmdbId: number
  title: string
  originalTitle: string | null
  year: string | null
}

export interface SubtitleSourceRecord {
  id: SubtitleSourceId
  enabled: boolean
  credentials: SubtitleSourceCredentials | null
  status: 'ok' | 'quota' | 'error' | null
  message: string | null
  resetAt: string | null
}

export interface SubtitleSettingsRepo {
  listSources(): Promise<SubtitleSourceRecord[]>
  saveSource(record: SubtitleSourceRecord): Promise<void>
  setSourceStatus(
    id: SubtitleSourceId,
    status: Pick<SubtitleSourceRecord, 'status' | 'message' | 'resetAt'>,
  ): Promise<void>
}

export interface TmdbTitleRef {
  kind: 'movie' | 'tv'
  tmdbId: number
}

export interface SubtitleSourceCredentials {
  apiKey: string
  username?: string
  password?: string
}

export type MusicGenreGraph = ReadonlyMap<string, readonly string[]>

export interface Metadata {
  musicGenreGraph(): Promise<MusicGenreGraph>
  mediaSourcesRepo: MediaSourcesRepo
  metadataSettingsRepo: MetadataSettingsRepo
  subtitleSettingsRepo: SubtitleSettingsRepo
  metadataAddons: MetadataAddonsProvider
  metadataCloud?: MetadataCloud
  mediaProvider: MediaProvider
  bookProvider: BookProvider
  composedBooks?: ComposedBooks
  doubanCover?(url: string): Promise<Response | null>
  musicProvider: MusicProvider
  composedMusicSearch?: ComposedMusicSearch
  composedMultiSearch?: ComposedMultiSearch
  musicSearchBatch?: MusicSearchBatch
  musicDetail: MusicDetailProvider
  checkMusicArtwork: CheckMusicArtwork
  artistAlbums: ArtistAlbumsProvider
  musicCharts?: MusicChartProvider
  musicCountryCharts?: MusicCountryChartProvider
  spotifyCharts?: SpotifyChartProvider
  listenBrainzCharts?: ListenBrainzChartProvider
  musicIds?: MusicIdMap
  recordingLyrics: RecordingLyricsProvider
  filmIds?: FilmIdMap
  airTimes: AirTimeProvider
  animeEpisodes: AnimeEpisodeProvider
}

export type DoubanBookList = 'top250' | 'latest'
