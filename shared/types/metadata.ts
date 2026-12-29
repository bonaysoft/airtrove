import type { MediaKind } from './common'

export interface MediaSearchItem {
  logoUrl?: string | null
  id: number
  kind: MediaKind
  title: string
  originalTitle: string
  overview: string
  posterUrl: string | null
  backdropUrl: string | null
  releaseYear: string | null
  rating: number | null
  genres: string[]
}

export interface BookCover {
  source: 'openlibrary' | 'doubanbook' | 'googlebooks'
  size: 'small' | 'medium' | 'large'
  url: string
}

export interface BookEditionSummary {
  mediaKey: string
  openLibraryId: string
  title: string | null
  publishYear: number | null
  languages: string[]
  isbnCandidates: string[]
}

export interface BookSearchItem {
  names?: CatalogName[]
  held?: boolean
  isbnCount?: number
  mediaKey: string
  title: string
  authors: string[]
  languages: string[]
  firstPublishYear: number | null
  coverUrl: string | null
  isbnCandidates: string[]
  editionKeys: string[]
  aliases: string[]
  authorRefs?: BookAuthorRef[]
}

export interface DoubanBookChartItem extends BookSearchItem {
  held: boolean
}

export interface BookAuthorRef {
  names?: CatalogName[]
  name: string
  id: string | null
}

export interface BookAuthorDetails {
  id: string
  name: string
  alternateNames: string[]
  photoUrl: string | null
  birthYear: number | null
  deathYear: number | null
  biography: BookAuthorBiography | null
}

export interface BookAuthorBiography {
  text: string
  source: 'wikipedia' | 'doubanbook' | 'openlibrary'
  url: string | null
}

export interface ResourcePage<T> {
  results: T[]
  page: number
  totalPages: number
  totalResults: number
}

export interface BookDetails extends BookSearchItem {
  degraded?: boolean
  degradedSources?: string[]
  requestedId?: string
  idAliases?: string[]
  authorIds?: string[]
  description: string | null
  subjects: string[]
  covers: BookCover[]
  workKey: string | null
  editionKey: string | null
  editions: BookEditionSummary[]
  source?: { provider: 'openlibrary' | 'doubanbook'; url: string } | null
  originalTitle?: string | null
  rating?: BookRating | null
  pageCount?: number | null
  publisher?: string | null
  translators?: string[]
  series?: string | null
}

export interface BookRating {
  source: 'doubanbook' | 'googlebooks'
  value: number
  scale: number
  votes: number
  url: string | null
}

export type MediaDiscoverSort =
  | 'popularity.desc'
  | 'vote_average.desc'
  | 'primary_release_date.desc'
  | 'first_air_date.desc'

export interface MediaDiscoverInput {
  kind: MediaKind
  language: string
  page: number
  sortBy?: MediaDiscoverSort
  genreId?: number
  originCountry?: string
  year?: number
  ratingGte?: number
}

export interface MediaDiscoverPage {
  results: MediaSearchItem[]
  page: number
  totalPages: number
  totalResults: number
}

export interface MediaChartPage extends MediaDiscoverPage {
  ranks: number[]
}

export interface MusicExternalId {
  source: string
  type: string
  id: string
}

export interface MusicArtistCredit {
  names?: CatalogName[]
  id: string | null
  externalIds?: MusicExternalId[]
  name: string
  joinPhrase: string
}

export interface MusicCoverArt {
  frontUrl: string | null
  frontThumbnailUrl: string | null
  backUrl: string | null
  backThumbnailUrl: string | null
}

export interface MusicAlbumSearchItem {
  releaseStatuses?: string[]
  mediaKey: string
  albumId: string
  title: string
  names?: CatalogName[]
  artist: string | null
  artists: MusicArtistCredit[]
  firstReleaseDate: string | null
  releaseYear: string | null
  releaseDate: string | null
  country: string | null
  primaryType: string | null
  secondaryTypes: string[]
  disambiguation: string | null
  coverArt: MusicCoverArt
  scoreLabel?: string | null
}

export interface CatalogName {
  value: string
  locale?: string | null
  primary?: boolean | null
  source?: string
}
export type MusicDiscoveryRange = 'week' | 'month' | 'year' | 'all_time'
export type MusicReleaseType = 'album' | 'ep' | 'single'

export interface MusicChartItem {
  mediaKey: string
  provider: 'deezer' | 'applemusic' | 'kworb' | 'listenbrainz'
  rank?: number
  releaseMbid?: string | null
  listenCount?: number | null
  resourceType: 'album' | 'track' | 'artist'
  pageKey: string
  title: string
  artist: string | null
  albumTitle: string | null
  releaseType: MusicReleaseType | null
  releaseDate: string | null
  explicit: boolean
  imageUrl: string | null
  thumbnailUrl: string | null
  standing: MusicChartStanding | null
}

export interface MusicChartStanding {
  move: number | null
  entry: 'new' | 'returning' | null
  days: number
  peak: number
  streams: number | null
}

export interface MusicAlias {
  name: string
  locale: string | null
  primary: boolean
  type: string | null
}

export interface MusicReleaseSummary {
  trackCount?: number | null
  mediaKey: string
  mbid: string
  title: string
  date: string | null
  country: string | null
  status: string | null
  barcode: string | null
  formats: string[]
}

export interface MusicTrack {
  names?: CatalogName[]
  artists?: MusicArtistCredit[]
  position: number
  number: string | null
  title: string
  lengthMs: number | null
  externalIds: MusicExternalId[]
  songKey: string | null
  isrcs: string[]
}

export interface MusicArtistSearchItem {
  mediaKey: string
  name: string
  names?: CatalogName[]
  type: string | null
  country: string | null
  disambiguation: string | null
  photoUrl: string | null
}

export interface MusicSongSearchItem {
  mediaKey: string
  title: string
  artists: string[]
  durationMs: number | null
  disambiguation: string | null
  album: { mediaKey: string; title: string; releaseYear: string | null } | null
  coverUrl: string | null
}

export interface MusicRecordingDetails {
  disambiguation?: string | null
  mediaKey: string
  idAliases: string[]
  externalIds: MusicExternalId[]
  title: string
  artists: MusicArtistCredit[]
  durationMs: number | null
  isrcs: string[]
  albumEditions: Array<{ mediaKey: string; title: string }>
  album: MusicRecordingAlbum | null
}

export interface MusicRecordingAlbum {
  mediaKey: string
  albumId: string
  title: string
  primaryType: string | null
  releaseYear: string | null
  coverArt: MusicCoverArt
}

export const MUSIC_ID_SOURCES = ['deezer', 'spotify', 'applemusic'] as const
export type MusicIdSource = (typeof MUSIC_ID_SOURCES)[number]
export const MUSIC_ID_TYPES = ['track', 'album', 'artist'] as const
export type MusicIdType = (typeof MUSIC_ID_TYPES)[number]

export interface MusicMedium {
  position: number
  format: string | null
  title: string | null
  trackCount: number
  tracks: MusicTrack[]
}

export interface MusicAlbumDetails extends MusicAlbumSearchItem {
  relatedAlbums?: MusicArtistDetails['albums']
  detailMediaKey: string
  idAliases: string[]
  externalIds: MusicExternalId[]
  releaseMbid: string | null
  preferredRelease: MusicReleaseSummary | null
  releases: MusicReleaseSummary[]
  releaseDate: string | null
  country: string | null
  barcode: string | null
  aliases: MusicAlias[]
  formats: string[]
  media: MusicMedium[]
  genres?: string[]
}

export interface MusicArtistRelease extends MusicAlbumSearchItem {
  fallbackImageUrl?: string | null
  appearance: boolean
  listenCount: number | null
}

export interface MusicArtistLink {
  mediaKey: string
  id: string
  name: string
  beginYear: number | null
  endYear: number | null
  ended: boolean
}

export interface MusicArtistTopTrack {
  mediaKey: string
  title: string
  artist: string
  durationMs: number | null
  listenCount: number
  albumTitle: string | null
  coverUrl: string | null
  thumbnailUrl: string | null
}

export interface MusicArtistDetails {
  mediaKey: string
  id: string
  idAliases?: string[]
  externalIds: MusicExternalId[]
  name: string
  type: string | null
  country: string | null
  disambiguation: string | null
  beginYear: string | null
  endYear: string | null
  genres: string[]
  albums: MusicArtistRelease[]
  essentialAlbums?: MusicArtistRelease[]
  topTracks?: MusicArtistTopTrack[]
  members?: MusicArtistLink[]
  groups?: MusicArtistLink[]
  listens?: { listenCount: number; listenerCount: number | null } | null
  photoUrl: string | null
  backgroundUrl: string | null
  requestedId?: string
  degraded?: boolean
  imageSource?: 'deezer' | 'fanart' | 'netease' | 'qqmusic' | 'kugou' | 'kuwo' | null
  sourceLinks?: { deezerId: string | null; wikidataId: string | null }
  similarArtists?: {
    id: string | null
    deezerId: string
    name: string
    imageUrl: string | null
    thumbnailUrl: string | null
  }[]
  biography: { summary: string; url: string } | null
}

export interface MediaGenre {
  id: number
  name: string
}

export interface MediaCredit {
  id: number
  name: string
  role: string
  portraitUrl: string | null
}

export interface MediaPerson {
  id: number
  name: string
  biography: string | null
  birthday: string | null
  deathday: string | null
  placeOfBirth: string | null
  knownForDepartment: string | null
  portraitUrl: string | null
}

export interface PersonSearchItem {
  id: number
  name: string
  knownForDepartment: string | null
  portraitUrl: string | null
  knownFor: string[]
}

export interface PersonCredit {
  kind: 'cast' | 'crew'
  role: string | null
  media: MediaSearchItem
}

export interface MediaPersonCredits {
  person: MediaPerson
  credits: PersonCredit[]
}

export interface MediaExternalIds {
  tmdb: string
  imdb: string | null
  tvdb: string | null
}

export type MediaWatchProviderGroupType = 'stream' | 'free' | 'ads' | 'rent' | 'buy'

export interface MediaWatchProvider {
  id: number
  name: string
  logoUrl: string | null
  url: string | null
}

export interface MediaWatchProviderGroup {
  type: MediaWatchProviderGroupType
  providers: MediaWatchProvider[]
}

export interface MediaWatchInfo {
  region: string
  link: string
  groups: MediaWatchProviderGroup[]
}

export interface MediaWatchClickouts {
  clickouts: Record<string, string>
}

export interface MediaVideo {
  name: string
  site: string
  type: string
  key: string
  official: boolean
  url: string
}

export interface MediaImage {
  type: 'backdrop' | 'poster' | 'logo'
  url: string
  width: number | null
  height: number | null
}

export interface MediaReleaseInfo {
  certification: string | null
  releaseDate: string | null
}

export interface MediaSeasonSummary {
  id: number
  seasonNumber: number
  title: string
  overview: string
  posterUrl: string | null
  airDate: string | null
  episodeCount: number | null
  rating: number | null
}

export interface MediaEpisode {
  id: number
  episodeNumber: number
  title: string
  overview: string
  stillUrl: string | null
  airDate: string | null
  runtime: string | null
  rating: number | null
}

export interface MediaSeasonDetails extends MediaSeasonSummary {
  seriesId: number
  episodes: MediaEpisode[]
}

export interface MediaCollection {
  id: number
  name: string
  parts: MediaSearchItem[]
}

export interface MediaDetails extends MediaSearchItem {
  aliases: string[]
  englishTitle: string | null
  genres: string[]
  tagline: string | null
  status: string | null
  homepage: string | null
  runtime: string | null
  runtimeMinutes?: number
  language: string | null
  country: string | null
  director: string | null
  directorId: number | null
  writers: string[]
  cast: MediaCredit[]
  watch: MediaWatchInfo | null
  videos: MediaVideo[]
  images: MediaImage[]
  logoUrl: string | null
  collection: MediaCollection | null
  directorFilms: MediaSearchItem[]
  recommendations: MediaSearchItem[]
  similar: MediaSearchItem[]
  seasons: MediaSeasonSummary[]
  releaseInfo: MediaReleaseInfo | null
  ids: MediaExternalIds
  externalRatings?: MediaExternalRating[]
  extrasContext?: string
}

export const MEDIA_SOURCE_KINDS = ['tmdb'] as const
export type MediaSourceKind = (typeof MEDIA_SOURCE_KINDS)[number]

export const DEFAULT_METADATA_LANGUAGE = 'en-US'

export const MEDIA_SOURCE_CONNECTIONS = ['proxy', 'direct'] as const
export type MediaSourceConnection = (typeof MEDIA_SOURCE_CONNECTIONS)[number]

export interface TmdbRuntimeConfig extends MetadataSourceRuntimeConfig {
  language: string
}

export interface MetadataSourceRuntimeConfig {
  connection: MediaSourceConnection
  proxyAvailable: boolean
  configured: boolean
}

export interface AppRuntimeConfig {
  tmdb: TmdbRuntimeConfig
}

export const METADATA_ADDON_IDS = ['airmeta', 'omdb', 'fanart', 'mdblist', 'bangumi', 'tvmaze', 'anizip'] as const
export type MetadataAddonId = (typeof METADATA_ADDON_IDS)[number]

export interface MetadataAddon {
  id: MetadataAddonId
  enabled: boolean
  takesKey: boolean
  switchable: boolean
  requiresKey: boolean
  available: boolean
  servedByAirMeta: boolean
  connection: MediaSourceConnection | null
  keyHint: string | null
  updatedAt: string | null
}

export interface MetadataAddonPatch {
  enabled?: boolean
  apiKey?: string
}

export const METADATA_LANGUAGES = ['zh-CN', 'en-US', 'original'] as const
export type MetadataLanguage = (typeof METADATA_LANGUAGES)[number]

export const METADATA_REFRESH_INTERVALS = ['daily', 'weekly', 'monthly'] as const
export type MetadataRefreshInterval = (typeof METADATA_REFRESH_INTERVALS)[number]

export interface MetadataPreferences {
  language: MetadataLanguage | null
  localizedArtwork: boolean
  refreshInterval: MetadataRefreshInterval
  lastRefreshedAt: string | null
  refreshRequestedAt: string | null
}

export type MetadataPreferencesPatch = Partial<
  Pick<MetadataPreferences, 'language' | 'localizedArtwork' | 'refreshInterval'>
>

export interface MediaExternalRating {
  source: 'imdb' | 'rottenTomatoes' | 'metacritic' | 'letterboxd' | 'trakt' | 'bangumi'
  value: string
  url: string | null
}

export interface MediaSourceSummary {
  id: string
  description: string | null
  kind: MediaSourceKind
  connection: MediaSourceConnection
  enabled: boolean
  healthStatus: 'unknown' | 'online' | 'offline'
  healthMessage: string | null
  healthCheckedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MediaSourceDetails extends MediaSourceSummary {
  credentials: Record<string, string>
  options: Record<string, string>
}

export interface MediaSourceHealth {
  status: 'unknown' | 'online' | 'offline'
  message: string | null
  checkedAt: string | null
}

export interface MediaSourceInput {
  description?: string
  kind: MediaSourceKind
  connection?: MediaSourceConnection
  credentials: Record<string, string>
  options: Record<string, string>
  enabled: boolean
}

export type CalendarEntryKind = 'movie' | 'series' | 'animation'

export type CalendarMovieRelease = 'theatrical' | 'digital' | 'physical'

export type CalendarEntryStatus = 'available' | 'following' | 'saved'

interface CalendarEntryBase {
  id: string
  date: string
  kind: CalendarEntryKind
  mediaKey: string
  tmdbId: number
  title: string
  posterUrl: string | null
  status: CalendarEntryStatus
}

export interface CalendarReleaseEntry extends CalendarEntryBase {
  type: 'release'
  kind: 'movie'
  release: CalendarMovieRelease
}

export interface CalendarEpisodeEntry extends CalendarEntryBase {
  type: 'episode'
  kind: 'series' | 'animation'
  seasonNumber: number
  episodeNumber: number
  episodeTitle: string | null
  seasonFinale: boolean
  airTime: string | null
}

export type CalendarEntry = CalendarReleaseEntry | CalendarEpisodeEntry

export interface CalendarRange {
  from: string
  to: string
}

export const SUBTITLE_SOURCE_IDS = ['assrt', 'opensubtitles'] as const
export type SubtitleSourceId = (typeof SUBTITLE_SOURCE_IDS)[number]
