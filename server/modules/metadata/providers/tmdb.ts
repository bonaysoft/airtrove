import { MetadataBusyError, ResourceUpstreamError, UpstreamNotFoundError } from '@server/kernel/errors'
import type { MediaKind } from '@shared/types/common'
import type {
  CalendarMovieRelease,
  CalendarRange,
  MediaChartPage,
  MediaCollection,
  MediaCredit,
  MediaDetails,
  MediaDiscoverInput,
  MediaDiscoverPage,
  MediaGenre,
  MediaImage,
  MediaPersonCredits,
  MediaReleaseInfo,
  MediaSearchItem,
  MediaSeasonDetails,
  MediaSeasonSummary,
  MediaVideo,
  MediaWatchInfo,
  MediaWatchProviderGroup,
  PersonCredit,
  PersonSearchItem,
} from '@shared/types/metadata'
import type { MediaSchedule } from '../domain/calendar'
import { fetchMetadata, type MetadataDestination } from '../gateways/airmeta-transport'
import { throwIfMetadataBusy } from '../gateways/metadata-cloud'
import type {
  ImdbTitle,
  MediaDetailsCoreFacts,
  MediaDetailsRead,
  MediaProvider,
  MetadataCloud,
  MetadataReadResult,
  SourceTarget,
  TmdbCollection,
  TmdbTitleExtras,
  TmdbTitleRef,
} from '../ports'

interface TmdbSearchResponse {
  results?: TmdbSearchResult[]
  page?: number
  total_pages?: number
  total_results?: number
}

interface TmdbSearchResult {
  id?: number
  media_type?: string
  title?: string
  name?: string
  original_title?: string
  original_name?: string
  overview?: string
  poster_path?: string | null
  backdrop_path?: string | null
  release_date?: string
  first_air_date?: string
  vote_average?: number
  genre_ids?: number[]
  popularity?: number
}

interface TmdbDetailsResponse extends TmdbSearchResult {
  adult?: boolean
  homepage?: string | null
  status?: string | null
  tagline?: string | null
  genres?: Array<{ id?: number; name?: string }>
  runtime?: number | null
  episode_run_time?: number[]
  original_language?: string
  production_countries?: Array<{ iso_3166_1?: string; name?: string }>
  origin_country?: string[]
  created_by?: Array<{ name?: string }>
  credits?: {
    cast?: TmdbCredit[]
    crew?: TmdbCredit[]
  }
  external_ids?: {
    imdb_id?: string | null
    tvdb_id?: number | null
  }
  translations?: {
    translations?: Array<{
      iso_3166_1?: string
      iso_639_1?: string
      data?: {
        title?: string
        name?: string
        overview?: string
        tagline?: string
        homepage?: string
      }
    }>
  }
  alternative_titles?: {
    titles?: Array<{ title?: string }>
    results?: Array<{ title?: string }>
  }
  'watch/providers'?: {
    results?: Record<string, TmdbWatchRegion>
  }
  videos?: {
    results?: TmdbVideo[]
  }
  images?: {
    backdrops?: TmdbImage[]
    posters?: TmdbImage[]
    logos?: TmdbImage[]
  }
  recommendations?: TmdbSearchResponse
  similar?: TmdbSearchResponse
  release_dates?: {
    results?: Array<{
      iso_3166_1?: string
      release_dates?: Array<{
        certification?: string
        release_date?: string
        type?: number
      }>
    }>
  }
  content_ratings?: {
    results?: Array<{
      iso_3166_1?: string
      rating?: string
    }>
  }
  seasons?: TmdbSeason[]
  last_air_date?: string | null
  next_episode_to_air?: unknown
  belongs_to_collection?: { id?: number; name?: string } | null
}

interface TmdbCollectionResponse {
  id?: number
  name?: string
  overview?: string
  poster_path?: string | null
  backdrop_path?: string | null
  parts?: TmdbSearchResult[]
}

interface TmdbMovieCreditsResponse {
  crew?: Array<TmdbSearchResult & { job?: string; popularity?: number }>
}

interface TmdbSeason {
  id?: number
  name?: string
  overview?: string
  poster_path?: string | null
  air_date?: string | null
  episode_count?: number
  season_number?: number
  vote_average?: number
}

interface TmdbSeasonDetailsResponse extends TmdbSeason {
  _id?: string
  episodes?: TmdbEpisode[]
}

interface TmdbEpisode {
  id?: number
  name?: string
  overview?: string
  still_path?: string | null
  air_date?: string | null
  episode_number?: number
  episode_type?: string
  runtime?: number | null
  vote_average?: number
}

interface TmdbWatchProvider {
  display_priority?: number
  logo_path?: string | null
  provider_id?: number
  provider_name?: string
}

interface TmdbWatchRegion {
  link?: string
  flatrate?: TmdbWatchProvider[]
  free?: TmdbWatchProvider[]
  ads?: TmdbWatchProvider[]
  rent?: TmdbWatchProvider[]
  buy?: TmdbWatchProvider[]
}

interface TmdbVideo {
  key?: string
  name?: string
  site?: string
  type?: string
  official?: boolean
}

interface TmdbImage {
  file_path?: string
  iso_639_1?: string | null
  width?: number
  height?: number
  vote_average?: number
}

interface TmdbCredit {
  id?: number
  name?: string
  job?: string
  department?: string
  character?: string
  profile_path?: string | null
}

interface TmdbPersonResponse {
  id?: number
  name?: string
  biography?: string
  birthday?: string | null
  deathday?: string | null
  place_of_birth?: string | null
  known_for_department?: string | null
  profile_path?: string | null
  combined_credits?: {
    cast?: Array<TmdbSearchResult & { character?: string }>
    crew?: Array<TmdbSearchResult & { job?: string }>
  }
}

interface TmdbPersonSearchResponse {
  results?: Array<{
    id?: number
    name?: string
    known_for_department?: string | null
    profile_path?: string | null
    popularity?: number
    known_for?: TmdbSearchResult[]
  }>
}

interface TmdbGenreResponse {
  genres?: Array<{ id?: number; name?: string }>
}

export const TMDB_API_BASE = 'https://api.themoviedb.org/3'
const GENRES_TTL_MS = 24 * 60 * 60 * 1000
const ANIMATION_GENRE_ID = 16
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p'
const TMDB_WEB_BASE = 'https://www.themoviedb.org'
const DEFAULT_WATCH_REGION = 'US'

const GENRE_READS = Symbol('genreReads')
type GenreReads = Map<string, Promise<MediaGenre[]>>

type TmdbClientTarget = Pick<SourceTarget, 'baseUrl' | 'auth' | 'signal'> & {
  [GENRE_READS]?: GenreReads
  metadataOrigin?: MetadataDestination
}

function toTarget(input: TmdbClientTarget): TmdbClientTarget {
  return {
    baseUrl: normalizeBaseUrl(input.baseUrl || TMDB_API_BASE),
    auth: input.auth,
    metadataOrigin: input.metadataOrigin,
    signal: input.signal,
    [GENRE_READS]: input[GENRE_READS],
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

async function readCatalogPage(
  target: TmdbClientTarget,
  url: URL,
  language: string,
  kind?: MediaKind,
): Promise<MediaChartPage> {
  const [response, movieGenres, tvGenres] = await Promise.all([
    fetchTmdb(target, url),
    kind === 'tv' ? Promise.resolve(new Map<number, string>()) : listGenreMap(target, 'movie', language),
    kind === 'movie' ? Promise.resolve(new Map<number, string>()) : listGenreMap(target, 'tv', language),
  ])
  const payload = (await response.json()) as TmdbSearchResponse
  if (
    !Number.isInteger(payload.page) ||
    !Number.isInteger(payload.total_pages) ||
    !Number.isInteger(payload.total_results) ||
    (payload.page as number) < 1 ||
    (payload.total_pages as number) < 0 ||
    (payload.total_results as number) < 0
  ) {
    throw new ResourceUpstreamError('TMDB catalog response is missing pagination metadata.')
  }
  const ranked = (payload.results ?? []).flatMap((item, index) => {
    const type = kind ?? item.media_type
    if (type !== 'movie' && type !== 'tv') return []
    const value = toMediaSearchItem({ ...item, media_type: type }, type === 'movie' ? movieGenres : tvGenres)
    return value ? [{ value, rank: ((payload.page as number) - 1) * 20 + index + 1 }] : []
  })
  return {
    results: ranked.map(({ value }) => value),
    ranks: ranked.map(({ rank }) => rank),
    page: payload.page as number,
    totalPages: payload.total_pages as number,
    totalResults: payload.total_results as number,
  }
}

export function searchCatalogPage(
  source: TmdbClientTarget,
  language: string,
  input: { query: string; page: number; kind?: MediaKind },
) {
  const target = toTarget(source)
  const url = new URL(
    `${target.baseUrl}/search/${input.kind === 'movie' ? 'movie' : input.kind === 'tv' ? 'tv' : 'multi'}`,
  )
  url.searchParams.set('query', input.query)
  url.searchParams.set('page', String(input.page))
  url.searchParams.set('language', language)
  url.searchParams.set('include_adult', 'false')
  return readCatalogPage(target, url, language, input.kind)
}

export function readChartPage(
  source: TmdbClientTarget,
  language: string,
  input: { chart: 'trending' | 'popular'; kind?: MediaKind; period?: 'day' | 'week'; page: number },
) {
  const target = toTarget(source)
  const endpoint =
    input.chart === 'trending'
      ? `trending/all/${input.period ?? 'day'}`
      : `${input.kind === 'movie' ? 'movie' : 'tv'}/popular`
  const url = new URL(`${target.baseUrl}/${endpoint}`)
  url.searchParams.set('language', language)
  url.searchParams.set('page', String(input.page))
  return readCatalogPage(target, url, language, input.kind)
}

export async function searchMedia(
  source: TmdbClientTarget,
  query: string,
  language: string,
): Promise<MediaSearchItem[]> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/search/multi`)
  url.searchParams.set('query', query)
  url.searchParams.set('language', language)
  url.searchParams.set('include_adult', 'false')

  const [response, movieGenres, tvGenres] = await Promise.all([
    fetchTmdb(target, url),
    listGenreMap(target, 'movie', language),
    listGenreMap(target, 'tv', language),
  ])
  const payload = (await response.json()) as TmdbSearchResponse
  return (payload.results ?? [])
    .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
    .map((item) => toMediaSearchItem(item, item.media_type === 'movie' ? movieGenres : tvGenres))
    .filter((item): item is MediaSearchItem => item !== null)
}

export async function getTrendingMedia(source: TmdbClientTarget, language: string): Promise<MediaSearchItem[]> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/trending/all/day`)
  url.searchParams.set('language', language)

  const [response, movieGenres, tvGenres] = await Promise.all([
    fetchTmdb(target, url),
    listGenreMap(target, 'movie', language),
    listGenreMap(target, 'tv', language),
  ])
  const payload = (await response.json()) as TmdbSearchResponse
  return (payload.results ?? [])
    .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
    .map((item) => toMediaSearchItem(item, item.media_type === 'movie' ? movieGenres : tvGenres))
    .filter((item): item is MediaSearchItem => item !== null)
}

export async function getPopularMedia(
  source: TmdbClientTarget,
  kind: MediaKind,
  language: string,
): Promise<MediaSearchItem[]> {
  const target = toTarget(source)
  const endpoint = kind === 'movie' ? 'movie' : 'tv'
  const url = new URL(`${target.baseUrl}/${endpoint}/popular`)
  url.searchParams.set('language', language)

  const [response, genres] = await Promise.all([fetchTmdb(target, url), listGenreMap(target, kind, language)])
  const payload = (await response.json()) as TmdbSearchResponse
  return (payload.results ?? [])
    .map((item) => toMediaSearchItem({ ...item, media_type: kind }, genres))
    .filter((item): item is MediaSearchItem => item !== null)
}

function summaryPath(source: SourceTarget, kind: MediaKind, id: number): string {
  const params = new URLSearchParams({
    language: source.language,
    append_to_response: 'images',
    include_image_language: [...new Set([source.language.slice(0, 2), 'en', 'null'])].join(','),
  })
  return `${kind}/${id}?${params}`
}

function toTitleSummary(source: SourceTarget, kind: MediaKind, id: number, payload: TmdbDetailsResponse) {
  const item = toMediaSearchItem({ ...payload, media_type: kind })
  if (!item || item.id !== id) throw new ResourceUpstreamError('TMDB summary has invalid title data.')
  const localizedArtwork = source.localizedArtwork !== false
  return {
    ...item,
    title: source.originalLanguage ? item.originalTitle : item.title,
    genres: (payload.genres ?? []).flatMap(({ name }) => (name ? [name] : [])),
    posterUrl: localizedArtwork ? item.posterUrl : (pickUnlocalizedPoster(payload) ?? item.posterUrl),
    logoUrl: pickLogo(
      payload.images?.logos ?? [],
      logoLanguages(source.language, payload.original_language, localizedArtwork),
    ),
  }
}

export async function getMediaSummary(
  source: TmdbClientTarget,
  kind: MediaKind,
  id: number,
  language: string,
): Promise<MediaSearchItem> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/${kind}/${id}`)
  url.searchParams.set('language', language)
  const [response, genres] = await Promise.all([fetchTmdb(target, url), listGenreMap(target, kind, language)])
  const payload = (await response.json()) as TmdbDetailsResponse
  const item = toMediaSearchItem({ ...payload, media_type: kind }, genres)
  if (!item) throw new ResourceUpstreamError('TMDB summary has invalid title data.')
  return item
}

type TmdbReads = (paths: string[]) => Promise<PromiseSettledResult<TmdbDetailsResponse>[]>

async function readCardSummaries(
  read: TmdbReads,
  source: SourceTarget,
  titles: readonly TmdbTitleRef[],
): Promise<PromiseSettledResult<MediaSearchItem>[]> {
  const answers = await read(titles.map(({ kind, tmdbId }) => summaryPath(source, kind, tmdbId)))
  return answers.map((answer, index) => {
    if (answer.status === 'rejected') return answer
    const { kind, tmdbId } = titles[index]
    try {
      return { status: 'fulfilled', value: toTitleSummary(source, kind, tmdbId, answer.value) }
    } catch (reason) {
      return { status: 'rejected', reason }
    }
  })
}

export async function discoverMedia(source: TmdbClientTarget, input: MediaDiscoverInput): Promise<MediaDiscoverPage> {
  const target = toTarget(source)
  const endpoint = input.kind === 'movie' ? 'movie' : 'tv'
  const url = new URL(`${target.baseUrl}/discover/${endpoint}`)
  url.searchParams.set('language', input.language)
  url.searchParams.set('include_adult', 'false')
  url.searchParams.set('page', String(input.page))
  url.searchParams.set('sort_by', input.sortBy ?? 'popularity.desc')

  if (input.genreId) url.searchParams.set('with_genres', String(input.genreId))
  if (input.originCountry) url.searchParams.set('with_origin_country', input.originCountry)
  if (input.ratingGte) url.searchParams.set('vote_average.gte', String(input.ratingGte))
  if (input.sortBy === 'vote_average.desc') url.searchParams.set('vote_count.gte', '200')
  if (input.sortBy === 'primary_release_date.desc' || input.sortBy === 'first_air_date.desc') {
    const today = new Date().toISOString().slice(0, 10)
    url.searchParams.set(input.kind === 'movie' ? 'primary_release_date.lte' : 'first_air_date.lte', today)
  }
  if (input.year) {
    url.searchParams.set(input.kind === 'movie' ? 'primary_release_year' : 'first_air_date_year', String(input.year))
  }

  return readCatalogPage(target, url, input.language, input.kind)
}

interface GenreListEntry {
  genres: MediaGenre[]
  expiresAt: number
}

const genreLists = new Map<string, GenreListEntry>()

export function resetTmdbGenreLists() {
  genreLists.clear()
}

export async function listMediaGenres(
  source: TmdbClientTarget,
  kind: MediaKind,
  language: string,
  now: () => number = Date.now,
): Promise<MediaGenre[]> {
  const target = toTarget(source)
  const key = `${target.baseUrl}|${kind}|${language}`
  const remembered = genreLists.get(key)
  if (remembered && remembered.expiresAt > now()) return remembered.genres
  const reads = target[GENRE_READS]
  const pending = reads?.get(key)
  if (pending) return pending
  const read = readMediaGenres(target, kind, language)
    .then((genres) => {
      genreLists.set(key, { genres, expiresAt: now() + GENRES_TTL_MS })
      return genres
    })
    .finally(() => reads?.delete(key))
  reads?.set(key, read)
  return read
}

async function readMediaGenres(target: TmdbClientTarget, kind: MediaKind, language: string): Promise<MediaGenre[]> {
  const endpoint = kind === 'movie' ? 'movie' : 'tv'
  const url = new URL(`${target.baseUrl}/genre/${endpoint}/list`)
  url.searchParams.set('language', language)

  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as TmdbGenreResponse
  return (payload.genres ?? [])
    .filter((genre): genre is { id: number; name: string } => Boolean(genre.id && genre.name))
    .map((genre) => ({ id: genre.id, name: genre.name }))
}

const TITLE_CORE_TTL_MS = 5 * 60 * 1000
const TITLE_CORE_MAX_ENTRIES = 200
interface TitleCoreEntry {
  facts: MediaDetailsCoreFacts
  expiresAt: number
}
const titleCoreMemo = new Map<string, TitleCoreEntry>()

export function resetTmdbTitleCoreMemo() {
  titleCoreMemo.clear()
}

function titleCoreKey(
  target: TmdbClientTarget,
  kind: MediaKind,
  id: number,
  language: string,
  localizedArtwork: boolean,
  originalLanguage: boolean,
): string {
  return `${target.baseUrl}|${kind}|${id}|${language}|${localizedArtwork ? '1' : '0'}|${originalLanguage ? '1' : '0'}`
}

function rememberTitleCore(key: string, facts: MediaDetailsCoreFacts, now: () => number = Date.now) {
  if (titleCoreMemo.has(key)) titleCoreMemo.delete(key)
  else if (titleCoreMemo.size >= TITLE_CORE_MAX_ENTRIES) {
    const oldest = titleCoreMemo.keys().next().value
    if (oldest !== undefined) titleCoreMemo.delete(oldest)
  }
  titleCoreMemo.set(key, { facts, expiresAt: now() + TITLE_CORE_TTL_MS })
}

export async function getMediaDetails(
  source: TmdbClientTarget & Pick<SourceTarget, 'localizedArtwork' | 'originalLanguage'>,
  kind: MediaKind,
  id: number,
  language: string,
  watchRegion = DEFAULT_WATCH_REGION,
): Promise<MediaDetailsRead> {
  const target = toTarget(source)
  const endpoint = kind === 'movie' ? 'movie' : 'tv'
  const url = new URL(`${target.baseUrl}/${endpoint}/${id}`)
  url.searchParams.set('language', language)
  url.searchParams.set(
    'append_to_response',
    [
      'credits',
      'external_ids',
      'translations',
      'alternative_titles',
      'watch/providers',
      'videos',
      'images',
      'recommendations',
      'similar',
      kind === 'movie' ? 'release_dates' : 'content_ratings',
    ].join(','),
  )
  url.searchParams.set('include_image_language', `${language.slice(0, 2)},en,null`)

  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as TmdbDetailsResponse
  const needsGenres = Boolean(payload.recommendations?.results?.length || payload.similar?.results?.length)
  const genres = needsGenres ? await listGenreMap(target, kind, language) : new Map<number, string>()
  const originalLanguage = Boolean(source.originalLanguage)
  const localizedArtwork = originalLanguage ? false : source.localizedArtwork !== false
  const details = toMediaDetails(
    kind,
    payload,
    genres,
    watchRegion,
    undefined,
    language,
    localizedArtwork,
    originalLanguage,
  )
  const coreFacts = coreFactsOf(kind, payload, details, language, localizedArtwork)
  rememberTitleCore(titleCoreKey(target, kind, id, language, localizedArtwork, originalLanguage), coreFacts)
  return { ...details, coreFacts }
}

export async function getTitleExtras(
  source: TmdbClientTarget & Pick<SourceTarget, 'localizedArtwork' | 'originalLanguage'>,
  kind: MediaKind,
  id: number,
  language: string,
  now: () => number = Date.now,
  facts?: MediaDetailsCoreFacts,
): Promise<TmdbTitleExtras> {
  const target = toTarget(source)
  const endpoint = kind === 'movie' ? 'movie' : 'tv'
  const originalLanguage = Boolean(source.originalLanguage)
  const localizedArtwork = originalLanguage ? false : source.localizedArtwork !== false
  const resolvedFacts =
    facts ??
    (await (async () => {
      const key = titleCoreKey(target, kind, id, language, localizedArtwork, originalLanguage)
      const cached = titleCoreMemo.get(key)
      return cached && cached.expiresAt > now()
        ? cached.facts
        : await readTitleCoreFacts(target, kind, id, language, localizedArtwork, originalLanguage, key, now)
    })())

  const [collection, directorFilms, logoUrl] = await Promise.all([
    kind === 'movie' && resolvedFacts.collectionId
      ? getMovieCollection(target, resolvedFacts.collectionId, language).catch(() => null)
      : null,
    kind === 'movie' && resolvedFacts.directorId
      ? getDirectedFilms(target, resolvedFacts.directorId, id, language).catch(() => [])
      : ([] as MediaSearchItem[]),
    fetchOriginalLanguageLogo(target, endpoint, id, resolvedFacts, language, localizedArtwork),
  ])
  return { facts: resolvedFacts, collection, directorFilms, logoUrl }
}

export async function getTitleFacts(
  source: TmdbClientTarget & Pick<SourceTarget, 'localizedArtwork' | 'originalLanguage'>,
  kind: MediaKind,
  id: number,
  language: string,
  now: () => number = Date.now,
): Promise<MediaDetailsCoreFacts> {
  const target = toTarget(source)
  const originalLanguage = Boolean(source.originalLanguage)
  const localizedArtwork = originalLanguage ? false : source.localizedArtwork !== false
  const key = titleCoreKey(target, kind, id, language, localizedArtwork, originalLanguage)
  const cached = titleCoreMemo.get(key)
  if (cached && cached.expiresAt > now()) return cached.facts
  return readTitleCoreFacts(target, kind, id, language, localizedArtwork, originalLanguage, key, now)
}

async function readTitleCoreFacts(
  target: TmdbClientTarget,
  kind: MediaKind,
  id: number,
  language: string,
  localizedArtwork: boolean,
  originalLanguage: boolean,
  key: string,
  now: () => number,
): Promise<MediaDetailsCoreFacts> {
  const endpoint = kind === 'movie' ? 'movie' : 'tv'
  const url = new URL(`${target.baseUrl}/${endpoint}/${id}`)
  url.searchParams.set('language', language)
  url.searchParams.set(
    'append_to_response',
    ['credits', 'external_ids', 'images', ...(originalLanguage ? ['translations'] : [])].join(','),
  )
  url.searchParams.set('include_image_language', `${language.slice(0, 2)},en,null`)
  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as TmdbDetailsResponse
  const details = toMediaDetails(
    kind,
    payload,
    new Map(),
    DEFAULT_WATCH_REGION,
    undefined,
    language,
    localizedArtwork,
    originalLanguage,
  )
  const facts = coreFactsOf(kind, payload, details, language, localizedArtwork)
  rememberTitleCore(key, facts, now)
  return facts
}

async function getMovieCollection(
  target: TmdbClientTarget,
  id: number,
  language: string,
  genres?: Map<number, string>,
): Promise<MediaCollection | null> {
  const collection = await getCollection(target, id, language, genres)
  if (!collection || collection.parts.length < 2) return null
  return { id: collection.id, name: collection.name, parts: collection.parts.map((part) => part.media) }
}

export async function getCollection(
  source: TmdbClientTarget,
  id: number,
  language: string,
  genres?: Map<number, string>,
): Promise<TmdbCollection | null> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/collection/${id}`)
  url.searchParams.set('language', language)
  let response: Response
  try {
    response = await fetchMetadata(target.metadataOrigin, url, tmdbRequestOptions(target.auth?.apiKey))
  } catch (cause) {
    target.signal?.throwIfAborted()
    throw new ResourceUpstreamError('TMDB request failed.', { cause })
  }
  target.signal?.throwIfAborted()
  await throwIfMetadataBusy(response, url, target.metadataOrigin)
  if (response.status === 404) {
    await response.body?.cancel()
    return null
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new ResourceUpstreamError(`TMDB request failed: ${response.status}`)
  }
  const payload = (await response.json()) as TmdbCollectionResponse
  if (!payload.id || !payload.name) return null
  const genreMap = genres ?? (await listGenreMap(target, 'movie', language))
  const parts = (payload.parts ?? [])
    .flatMap((part) => {
      const media = toMediaSearchItem({ ...part, media_type: 'movie' }, genreMap)
      return media ? [{ media, releaseDate: part.release_date || null }] : []
    })
    .sort((a, b) => (a.releaseDate ?? '9999').localeCompare(b.releaseDate ?? '9999'))
  return {
    id: payload.id,
    name: payload.name,
    overview: payload.overview || null,
    posterUrl: payload.poster_path ? `${TMDB_IMAGE_BASE}/w342${payload.poster_path}` : null,
    backdropUrl: payload.backdrop_path ? `${TMDB_IMAGE_BASE}/original${payload.backdrop_path}` : null,
    parts,
  }
}

async function getDirectedFilms(
  target: TmdbClientTarget,
  personId: number,
  excludeId: number,
  language: string,
): Promise<MediaSearchItem[]> {
  const url = new URL(`${target.baseUrl}/person/${personId}/movie_credits`)
  url.searchParams.set('language', language)
  const payload = (await (await fetchTmdb(target, url)).json()) as TmdbMovieCreditsResponse
  const directed = (payload.crew ?? []).filter((credit) => credit.job === 'Director')
  if (directed.length === 0) return []
  const genres = await listGenreMap(target, 'movie', language)
  const seen = new Set<number>([excludeId])
  return directed
    .sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))
    .map((credit) => toMediaSearchItem({ ...credit, media_type: 'movie' }, genres))
    .filter((item): item is MediaSearchItem => {
      if (!item || seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    .slice(0, 12)
}

export async function getImdbId(source: TmdbClientTarget, kind: MediaKind, id: number): Promise<string | null> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/${kind === 'movie' ? 'movie' : 'tv'}/${id}/external_ids`)
  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as { imdb_id?: string | null }
  return payload.imdb_id?.trim() || null
}

const LIST_MAX_PAGES = 50

export async function getList(
  source: TmdbClientTarget,
  id: string,
): Promise<{ name: string; items: TmdbTitleRef[] } | null> {
  const target = toTarget(source)
  const items: TmdbTitleRef[] = []
  let name = ''
  for (let page = 1; page <= LIST_MAX_PAGES; page += 1) {
    const url = new URL(`${target.baseUrl}/list/${encodeURIComponent(id)}`)
    url.searchParams.set('page', String(page))
    let response: Response
    try {
      response = await fetchMetadata(target.metadataOrigin, url, tmdbRequestOptions(target.auth?.apiKey))
    } catch (cause) {
      throw new ResourceUpstreamError('TMDB request failed.', { cause })
    }
    await throwIfMetadataBusy(response, url, target.metadataOrigin)
    if (response.status === 404) return null
    if (!response.ok) throw new ResourceUpstreamError(`TMDB request failed: ${response.status}`)
    const payload = (await response.json()) as {
      name?: string
      total_pages?: number
      items?: Array<{ id?: number; media_type?: string }>
    }
    name = payload.name || name
    for (const item of payload.items ?? []) {
      if (item.id && (item.media_type === 'movie' || item.media_type === 'tv'))
        items.push({ kind: item.media_type, tmdbId: item.id })
    }
    if (!payload.total_pages || page >= payload.total_pages || (payload.items ?? []).length === 0) break
  }
  return { name, items }
}

interface TmdbFindResult {
  id?: number
  title?: string
  name?: string
  original_title?: string
  original_name?: string
  release_date?: string
  first_air_date?: string
}

export async function findByImdbId(source: TmdbClientTarget, imdbId: string): Promise<ImdbTitle | null> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/find/${encodeURIComponent(imdbId)}`)
  url.searchParams.set('external_source', 'imdb_id')
  url.searchParams.set('language', 'en-US')
  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as { movie_results?: TmdbFindResult[]; tv_results?: TmdbFindResult[] }
  const movie = payload.movie_results?.find((item) => item.id)
  if (movie?.id) {
    return {
      kind: 'movie',
      tmdbId: movie.id,
      title: movie.title || movie.original_title || '',
      originalTitle: movie.original_title || null,
      year: movie.release_date?.slice(0, 4) || null,
    }
  }
  const show = payload.tv_results?.find((item) => item.id)
  if (show?.id) {
    return {
      kind: 'tv',
      tmdbId: show.id,
      title: show.name || show.original_name || '',
      originalTitle: show.original_name || null,
      year: show.first_air_date?.slice(0, 4) || null,
    }
  }
  return null
}

const ROMAJI_TITLE_TYPES = new Set(['romaji', 'romanized', 'romanization'])

export async function getRomajiTitles(source: TmdbClientTarget, tmdbId: number): Promise<string[]> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/tv/${tmdbId}`)
  url.searchParams.set('append_to_response', 'alternative_titles')
  let response: Response
  try {
    response = await fetchTmdb(target, url)
  } catch (error) {
    if (error instanceof UpstreamNotFoundError) return []
    throw error
  }
  const payload = (await response.json()) as { alternative_titles?: { results?: unknown } } | null
  const results = payload?.alternative_titles?.results
  if (!Array.isArray(results)) return []
  return results.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const { type, title } = entry as { type?: unknown; title?: unknown }
    if (typeof type !== 'string' || typeof title !== 'string') return []
    if (!ROMAJI_TITLE_TYPES.has(type.trim().toLowerCase())) return []
    const trimmed = title.trim()
    return trimmed ? [trimmed] : []
  })
}

export async function getSeriesSeasons(
  source: TmdbClientTarget,
  id: number,
  language: string,
): Promise<MediaSeasonSummary[]> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/tv/${id}`)
  url.searchParams.set('language', language)

  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as TmdbDetailsResponse
  if (!payload.id) {
    throw new ResourceUpstreamError('TMDB series response is missing required fields.')
  }
  return toSeasonSummaries(payload.seasons ?? [])
}

export async function getSeasonDetails(
  source: TmdbClientTarget,
  seriesId: number,
  seasonNumber: number,
  language: string,
): Promise<MediaSeasonDetails> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/tv/${seriesId}/season/${seasonNumber}`)
  url.searchParams.set('language', language)

  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as TmdbSeasonDetailsResponse
  return toSeasonDetails(seriesId, payload)
}

export async function getPersonCredits(
  source: TmdbClientTarget,
  id: number,
  language: string,
): Promise<MediaPersonCredits> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/person/${id}`)
  url.searchParams.set('language', language)
  url.searchParams.set('append_to_response', 'combined_credits')

  const response = await fetchTmdb(target, url)
  const payload = (await response.json()) as TmdbPersonResponse

  if (!payload.id || !payload.name) {
    throw new Error('TMDB person response is missing required fields.')
  }

  const cast = payload.combined_credits?.cast ?? []
  const directed = (payload.combined_credits?.crew ?? []).filter((item) => item.job === PERSON_DIRECTOR_JOB)
  const all = [...cast, ...directed]
  const [movieGenres, tvGenres] = await Promise.all([
    all.some((item) => item.media_type === 'movie')
      ? listGenreMap(target, 'movie', language)
      : Promise.resolve(new Map<number, string>()),
    all.some((item) => item.media_type === 'tv')
      ? listGenreMap(target, 'tv', language)
      : Promise.resolve(new Map<number, string>()),
  ])

  const genresOf = (item: TmdbSearchResult) => (item.media_type === 'movie' ? movieGenres : tvGenres)
  const credits = [
    ...personCreditsOf(cast, 'cast', (item) => item.character, genresOf),
    ...personCreditsOf(directed, 'crew', (item) => item.job, genresOf),
  ]

  return {
    person: {
      id: payload.id,
      name: payload.name,
      biography: payload.biography?.trim() || null,
      birthday: payload.birthday ?? null,
      deathday: payload.deathday ?? null,
      placeOfBirth: payload.place_of_birth ?? null,
      knownForDepartment: payload.known_for_department ?? null,
      portraitUrl: payload.profile_path ? `${TMDB_IMAGE_BASE}/w342${payload.profile_path}` : null,
    },
    credits,
  }
}

const PERSON_DIRECTOR_JOB = 'Director'

function personCreditsOf<T extends TmdbSearchResult>(
  items: T[],
  kind: PersonCredit['kind'],
  roleOf: (item: T) => string | undefined,
  genresOf: (item: TmdbSearchResult) => Map<number, string>,
): PersonCredit[] {
  const seen = new Set<string>()
  const credits: PersonCredit[] = []
  for (const item of [...items].sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))) {
    if (item.media_type !== 'movie' && item.media_type !== 'tv') continue
    const media = toMediaSearchItem(item, genresOf(item))
    if (!media) continue
    const key = `${media.kind}:${media.id}`
    if (seen.has(key)) continue
    seen.add(key)
    credits.push({ kind, role: roleOf(item)?.trim() || null, media })
  }
  return credits
}

export async function searchPeople(
  source: TmdbClientTarget,
  query: string,
  language: string,
): Promise<PersonSearchItem[]> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/search/person`)
  url.searchParams.set('query', query)
  url.searchParams.set('language', language)
  url.searchParams.set('include_adult', 'false')

  const payload = (await (await fetchTmdb(target, url)).json()) as TmdbPersonSearchResponse
  return (payload.results ?? []).flatMap((item) =>
    item.id && item.name
      ? [
          {
            id: item.id,
            name: item.name,
            knownForDepartment: item.known_for_department ?? null,
            portraitUrl: item.profile_path ? `${TMDB_IMAGE_BASE}/w185${item.profile_path}` : null,
            knownFor: (item.known_for ?? []).map((title) => (title.title ?? title.name ?? '').trim()).filter(Boolean),
          },
        ]
      : [],
  )
}

export async function getWatchClickouts(kind: MediaKind, id: number, region: string): Promise<Record<string, string>> {
  const path = kind === 'movie' ? 'movie' : 'tv'
  const url = new URL(`${TMDB_WEB_BASE}/${path}/${id}/remote/watch`)
  url.searchParams.set('translate', 'false')
  url.searchParams.set('locale', region)

  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'text/html',
        'X-Requested-With': 'XMLHttpRequest',
      },
      signal: AbortSignal.timeout(3500),
    })
    if (!response.ok) return {}
    return Object.fromEntries(parseWatchClickouts(await response.text()))
  } catch {
    return {}
  }
}

const ENDED_SERIES_STATUSES = new Set(['Ended', 'Canceled'])
const ENDED_MOVIE_GRACE_MS = 180 * 24 * 60 * 60 * 1000

function isEndedMovie(releases: MediaSchedule['releases'], now = Date.now()): boolean {
  if (releases.length === 0) return false
  const cutoff = new Date(now - ENDED_MOVIE_GRACE_MS).toISOString().slice(0, 10)
  return releases.every((release) => release.date < cutoff)
}

function seriesSkipsSeasons(payload: TmdbDetailsResponse, range: CalendarRange): boolean {
  return Boolean(!payload.next_episode_to_air && payload.last_air_date && payload.last_air_date < range.from)
}

function parseScheduleHeader(kind: MediaKind, payload: TmdbDetailsResponse) {
  const title = kind === 'movie' ? payload.title : payload.name
  if (!title) throw new ResourceUpstreamError('TMDB schedule response is missing the title.')
  return {
    title,
    posterUrl: payload.poster_path ? `${TMDB_IMAGE_BASE}/w154${payload.poster_path}` : null,
  }
}

function parseSeasonEpisodes(
  payload: Record<string, TmdbSeasonDetailsResponse | undefined>,
  seasonNumbers: number[],
): Pick<MediaSchedule, 'episodes' | 'externalIds'> {
  const ids = (payload as { external_ids?: TmdbDetailsResponse['external_ids'] }).external_ids
  const externalIds = ids?.tvdb_id || ids?.imdb_id ? { tvdb: ids.tvdb_id || null, imdb: ids.imdb_id || null } : null
  const episodes = seasonNumbers.flatMap((seasonNumber) => {
    const season = payload[`season/${seasonNumber}`]
    if (!season) throw new ResourceUpstreamError(`TMDB response is missing season ${seasonNumber}.`)
    return (season.episodes ?? []).flatMap((episode) =>
      episode.air_date && episode.episode_number
        ? [
            {
              date: episode.air_date.slice(0, 10),
              seasonNumber,
              episodeNumber: episode.episode_number,
              episodeTitle: episode.name?.trim() || null,
              seasonFinale: episode.episode_type === 'finale',
            },
          ]
        : [],
    )
  })
  return { episodes, externalIds }
}

export async function getMediaSchedule(
  source: TmdbClientTarget,
  kind: MediaKind,
  id: number,
  range: CalendarRange,
  language: string,
): Promise<MediaSchedule> {
  const target = toTarget(source)
  const url = new URL(`${target.baseUrl}/${kind}/${id}`)
  url.searchParams.set('language', language)
  if (kind === 'movie') url.searchParams.set('append_to_response', 'release_dates')

  const payload = (await (await fetchTmdb(target, url)).json()) as TmdbDetailsResponse
  const heading = parseScheduleHeader(kind, payload)

  if (kind === 'movie') {
    const releases = toMovieReleases(payload)
    const ended = isEndedMovie(releases)
    return {
      ...heading,
      animation: false,
      releases,
      episodes: [],
      externalIds: null,
      ...(ended ? { ended: true } : {}),
    }
  }

  const ended = Boolean(payload.status && ENDED_SERIES_STATUSES.has(payload.status))
  const seasonNumbers = seriesSkipsSeasons(payload, range) ? [] : seasonsOverlapping(payload.seasons ?? [], range)
  return {
    ...heading,
    animation: (payload.genres ?? []).some((genre) => genre.id === ANIMATION_GENRE_ID),
    releases: [],
    ...(await readScheduledEpisodes(target, id, seasonNumbers, language)),
    ...(ended ? { ended: true } : {}),
  }
}

const SCHEDULE_BATCH_CHUNK = 50

function scheduleBatchError(answer: MetadataReadResult | undefined): Error {
  if (answer?.retryAfterSeconds !== undefined) return new MetadataBusyError(answer.retryAfterSeconds)
  if (answer?.status === 404) return new UpstreamNotFoundError('TMDB request failed: 404')
  return new ResourceUpstreamError(`TMDB request failed: ${answer?.status ?? 502}`)
}

async function runSequentialBatches(cloud: MetadataCloud, reads: Array<{ provider: 'tmdb'; path: string }>) {
  const answers: MetadataReadResult[] = []
  for (let start = 0; start < reads.length; start += SCHEDULE_BATCH_CHUNK) {
    const chunk = await cloud.batch(reads.slice(start, start + SCHEDULE_BATCH_CHUNK))
    answers.push(...chunk)
    const busy = chunk.find((answer) => answer.retryAfterSeconds !== undefined)
    if (busy) {
      for (let rest = start + SCHEDULE_BATCH_CHUNK; rest < reads.length; rest += 1) {
        answers.push({ status: 429, body: null, retryAfterSeconds: busy.retryAfterSeconds })
      }
      break
    }
  }
  return answers
}

function tmdbReads(target: TmdbClientTarget, cloud?: MetadataCloud): TmdbReads {
  const mirror = cloud?.baseUrl('tmdb')
  if (cloud && mirror && !target.auth?.apiKey && normalizeBaseUrl(target.baseUrl) === normalizeBaseUrl(mirror)) {
    return async (paths) => {
      const answers = await runSequentialBatches(
        cloud,
        paths.map((path) => ({ provider: 'tmdb', path })),
      )
      return paths.map((_, index) => {
        const answer = answers[index]
        return !answer || answer.status < 200 || answer.status >= 300 || !answer.body || typeof answer.body !== 'object'
          ? { status: 'rejected', reason: scheduleBatchError(answer) }
          : { status: 'fulfilled', value: answer.body as TmdbDetailsResponse }
      })
    }
  }
  return (paths) =>
    Promise.allSettled(
      paths.map(async (path) => {
        const response = await fetchTmdb(target, new URL(`${target.baseUrl}/${path}`))
        return (await response.json()) as TmdbDetailsResponse
      }),
    )
}

async function readSchedules(
  readBatch: TmdbReads,
  language: string,
  reads: ReadonlyArray<{ kind: MediaKind; id: number; range: CalendarRange }>,
): Promise<PromiseSettledResult<MediaSchedule>[]> {
  if (reads.length === 0) return []
  const langParam = encodeURIComponent(language)
  const firstRound = await readBatch(
    reads.map(({ kind, id }) =>
      kind === 'movie'
        ? `movie/${id}?language=${langParam}&append_to_response=release_dates`
        : `tv/${id}?language=${langParam}`,
    ),
  )

  const results: Array<PromiseSettledResult<MediaSchedule> | null> = new Array(reads.length).fill(null)
  const seasonPending: Array<{
    index: number
    heading: { title: string; posterUrl: string | null }
    animation: boolean
    ended: boolean
    id: number
    seasonNumbers: number[]
  }> = []

  for (let index = 0; index < reads.length; index += 1) {
    const read = reads[index]
    const answer = firstRound[index]
    if (answer.status === 'rejected') {
      results[index] = answer
      continue
    }
    try {
      const payload = answer.value
      const heading = parseScheduleHeader(read.kind, payload)
      if (read.kind === 'movie') {
        const releases = toMovieReleases(payload)
        const ended = isEndedMovie(releases)
        results[index] = {
          status: 'fulfilled',
          value: {
            ...heading,
            animation: false,
            releases,
            episodes: [],
            externalIds: null,
            ...(ended ? { ended: true } : {}),
          },
        }
        continue
      }
      const animation = (payload.genres ?? []).some((genre) => genre.id === ANIMATION_GENRE_ID)
      const ended = Boolean(payload.status && ENDED_SERIES_STATUSES.has(payload.status))
      const seasonNumbers = seriesSkipsSeasons(payload, read.range)
        ? []
        : seasonsOverlapping(payload.seasons ?? [], read.range)
      if (seasonNumbers.length === 0) {
        results[index] = {
          status: 'fulfilled',
          value: {
            ...heading,
            animation,
            releases: [],
            episodes: [],
            externalIds: null,
            ...(ended ? { ended: true } : {}),
          },
        }
      } else {
        seasonPending.push({ index, heading, animation, ended, id: read.id, seasonNumbers })
      }
    } catch (reason) {
      results[index] = { status: 'rejected', reason }
    }
  }

  const busyAfterFirst = firstRound.reduce(
    (max, answer) =>
      answer.status === 'rejected' && answer.reason instanceof MetadataBusyError
        ? Math.max(max, answer.reason.retryAfterSeconds)
        : max,
    0,
  )
  if (seasonPending.length > 0 && busyAfterFirst > 0) {
    const busyError = new MetadataBusyError(busyAfterFirst)
    for (const item of seasonPending) {
      results[item.index] = { status: 'rejected', reason: busyError }
    }
  } else if (seasonPending.length > 0) {
    const secondRound = await readBatch(
      seasonPending.map(
        ({ id, seasonNumbers }) =>
          `tv/${id}?language=${langParam}&append_to_response=${encodeURIComponent(
            [...seasonNumbers.map((number) => `season/${number}`), 'external_ids'].join(','),
          )}`,
      ),
    )
    for (let i = 0; i < seasonPending.length; i += 1) {
      const item = seasonPending[i]
      const answer = secondRound[i]
      if (answer.status === 'rejected') {
        results[item.index] = answer
        continue
      }
      try {
        const parsed = parseSeasonEpisodes(
          answer.value as unknown as Record<string, TmdbSeasonDetailsResponse | undefined>,
          item.seasonNumbers,
        )
        results[item.index] = {
          status: 'fulfilled',
          value: {
            ...item.heading,
            animation: item.animation,
            releases: [],
            ...parsed,
            ...(item.ended ? { ended: true } : {}),
          },
        }
      } catch (reason) {
        results[item.index] = { status: 'rejected', reason }
      }
    }
  }

  return results as Array<PromiseSettledResult<MediaSchedule>>
}

const MOVIE_RELEASE_TYPES: Record<number, CalendarMovieRelease> = {
  2: 'theatrical',
  3: 'theatrical',
  4: 'digital',
  5: 'physical',
}

function toMovieReleases(payload: TmdbDetailsResponse): MediaSchedule['releases'] {
  const region = payload.release_dates?.results?.find((item) => item.iso_3166_1 === DEFAULT_WATCH_REGION)
  if (!region) {
    return payload.release_date ? [{ date: payload.release_date.slice(0, 10), release: 'theatrical' }] : []
  }

  const earliest = new Map<CalendarMovieRelease, string>()
  for (const item of region.release_dates ?? []) {
    const release = item.type === undefined ? undefined : MOVIE_RELEASE_TYPES[item.type]
    if (!release || !item.release_date) continue
    const date = item.release_date.slice(0, 10)
    const current = earliest.get(release)
    if (!current || date < current) earliest.set(release, date)
  }
  return [...earliest].map(([release, date]) => ({ date, release }))
}

export function seasonsOverlapping(seasons: TmdbSeason[], range: CalendarRange): number[] {
  const dated = seasons
    .filter((season): season is TmdbSeason & { season_number: number; air_date: string } =>
      Boolean(season.season_number && season.season_number > 0 && season.air_date),
    )
    .sort((a, b) => a.season_number - b.season_number)
  const datedNumbers = dated
    .filter((season, index) => {
      const next = dated[index + 1]
      return season.air_date <= range.to && (!next || next.air_date >= range.from)
    })
    .map((season) => season.season_number)
  const undatedNumbers = seasons
    .filter((season): season is TmdbSeason & { season_number: number } =>
      Boolean(season.season_number && season.season_number > 0 && !season.air_date && (season.episode_count ?? 0) > 0),
    )
    .sort((a, b) => a.season_number - b.season_number)
    .filter((season) => {
      const earlier = dated.filter((candidate) => candidate.season_number < season.season_number).at(-1)
      const later = dated.find((candidate) => candidate.season_number > season.season_number)
      return (!earlier || earlier.air_date <= range.to) && (!later || later.air_date >= range.from)
    })
    .map((season) => season.season_number)
  if (undatedNumbers.length > 0 && datedNumbers.length + undatedNumbers.length > 19) return datedNumbers
  return [...datedNumbers, ...undatedNumbers].sort((a, b) => a - b)
}

async function readScheduledEpisodes(
  target: TmdbClientTarget,
  seriesId: number,
  seasonNumbers: number[],
  language: string,
): Promise<Pick<MediaSchedule, 'episodes' | 'externalIds'>> {
  if (seasonNumbers.length === 0) return { episodes: [], externalIds: null }
  const url = new URL(`${target.baseUrl}/tv/${seriesId}`)
  url.searchParams.set('language', language)
  url.searchParams.set(
    'append_to_response',
    [...seasonNumbers.map((number) => `season/${number}`), 'external_ids'].join(','),
  )

  const payload = (await (await fetchTmdb(target, url)).json()) as Record<string, TmdbSeasonDetailsResponse | undefined>
  return parseSeasonEpisodes(payload, seasonNumbers)
}

async function fetchTmdb(target: TmdbClientTarget, url: URL): Promise<Response> {
  let response: Response
  try {
    response = await fetchMetadata(target.metadataOrigin, url, tmdbRequestOptions(target.auth?.apiKey, target.signal))
  } catch (cause) {
    target.signal?.throwIfAborted()
    throw new ResourceUpstreamError('TMDB request failed.', { cause })
  }
  target.signal?.throwIfAborted()
  await throwIfMetadataBusy(response, url, target.metadataOrigin)

  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404) throw new UpstreamNotFoundError('TMDB request failed: 404')
    throw new ResourceUpstreamError(`TMDB request failed: ${response.status}`)
  }

  return response
}

function tmdbRequestOptions(apiKey?: string, signal?: AbortSignal) {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }
  const timeout = AbortSignal.timeout(10_000)
  return { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
}

function toMediaSearchItem(item: TmdbSearchResult, genreMap = new Map<number, string>()): MediaSearchItem | null {
  if (!item.id || (item.media_type !== 'movie' && item.media_type !== 'tv')) {
    return null
  }

  const kind = item.media_type as MediaKind
  const title = kind === 'movie' ? item.title : item.name
  const originalTitle = kind === 'movie' ? item.original_title : item.original_name
  const date = kind === 'movie' ? item.release_date : item.first_air_date

  if (!title) {
    return null
  }

  return {
    id: item.id,
    kind,
    title,
    originalTitle: originalTitle || title,
    overview: item.overview || '',
    posterUrl: item.poster_path ? `${TMDB_IMAGE_BASE}/w342${item.poster_path}` : null,
    backdropUrl: item.backdrop_path ? `${TMDB_IMAGE_BASE}/w780${item.backdrop_path}` : null,
    releaseYear: date ? date.slice(0, 4) : null,
    rating: typeof item.vote_average === 'number' ? item.vote_average : null,
    genres: (item.genre_ids ?? []).map((id) => genreMap.get(id)).filter((name): name is string => Boolean(name)),
  }
}

async function listGenreMap(target: TmdbClientTarget, kind: MediaKind, language: string): Promise<Map<number, string>> {
  return new Map((await listMediaGenres(target, kind, language)).map((genre) => [genre.id, genre.name]))
}

function toMediaDetails(
  kind: MediaKind,
  item: TmdbDetailsResponse,
  genreMap: Map<number, string>,
  watchRegion: string,
  watchClickouts = new Map<string, string>(),
  language = 'en-US',
  localizedArtwork = true,
  originalLanguage = false,
): MediaDetails {
  const searchItem = toMediaSearchItem(
    {
      ...item,
      media_type: kind,
    },
    genreMap,
  )

  if (!searchItem) {
    throw new Error('TMDB details response is missing required media fields.')
  }

  const directors = kind === 'movie' ? getCrewNames(item.credits?.crew, ['Director']) : getCreatorNames(item)
  const writers = getCrewNames(item.credits?.crew, ['Writer', 'Screenplay', 'Story', 'Novel', 'Teleplay'])
  const runtimeMinutes = kind === 'movie' ? item.runtime : item.episode_run_time?.[0]

  const posterUrl = localizedArtwork ? searchItem.posterUrl : (pickUnlocalizedPoster(item) ?? searchItem.posterUrl)
  const needsOriginalTranslation = Boolean(
    originalLanguage &&
      item.original_language &&
      !language.toLowerCase().startsWith(item.original_language.toLowerCase()),
  )
  const originalTranslation = needsOriginalTranslation ? originalTranslationOf(item) : undefined

  return {
    ...searchItem,
    title: originalLanguage ? searchItem.originalTitle : searchItem.title,
    overview: originalTranslation?.data?.overview?.trim() || searchItem.overview,
    posterUrl,
    aliases: getAliasTitles(item, searchItem),
    englishTitle: getEnglishTitle(kind, item, searchItem),
    genres: (item.genres ?? []).map((genre) => genre.name).filter((name): name is string => Boolean(name)),
    tagline: (originalTranslation?.data?.tagline ?? item.tagline)?.trim() || null,
    status: item.status ?? null,
    homepage: (originalTranslation?.data?.homepage ?? item.homepage)?.trim() || null,
    ...(typeof runtimeMinutes === 'number' && runtimeMinutes > 0
      ? { runtime: formatRuntime(runtimeMinutes), runtimeMinutes }
      : { runtime: null }),
    language: item.original_language?.toUpperCase() ?? null,
    country: item.production_countries?.[0]?.name ?? item.origin_country?.[0] ?? null,
    director: directors[0] ?? null,
    directorId: kind === 'movie' ? (getCrewIds(item.credits?.crew, ['Director'])[0] ?? null) : null,
    writers,
    cast: toMediaCredits(item.credits?.cast ?? []),
    watch: toWatchInfo(item['watch/providers'], watchRegion, watchClickouts),
    videos: toMediaVideos(item.videos?.results ?? []),
    images: toMediaImages(item.images),
    logoUrl: pickLogo(item.images?.logos ?? [], logoLanguages(language, item.original_language, localizedArtwork)),
    collection: null,
    directorFilms: [],
    recommendations: toMediaResults(kind, item.recommendations?.results ?? [], genreMap),
    similar: toMediaResults(kind, item.similar?.results ?? [], genreMap),
    seasons: kind === 'tv' ? toSeasonSummaries(item.seasons ?? []) : [],
    releaseInfo: kind === 'movie' ? toMovieReleaseInfo(item.release_dates) : toTvReleaseInfo(item.content_ratings),
    ids: {
      tmdb: String(searchItem.id),
      imdb: item.external_ids?.imdb_id ?? null,
      tvdb: item.external_ids?.tvdb_id ? String(item.external_ids.tvdb_id) : null,
    },
  }
}

function originalTranslationOf(item: TmdbDetailsResponse) {
  const original = item.original_language?.toLowerCase()
  if (!original) return undefined
  const matches = (item.translations?.translations ?? []).filter(
    (candidate) => candidate.iso_639_1?.toLowerCase() === original,
  )
  if (matches.length === 0) return undefined
  const country = (item.origin_country?.[0] ?? item.production_countries?.[0]?.iso_3166_1)?.toUpperCase()
  return (
    (country
      ? matches.find((candidate) => candidate.iso_3166_1?.toUpperCase() === country && candidate.data?.overview?.trim())
      : undefined) ??
    matches.find((candidate) => candidate.data?.overview?.trim()) ??
    (country ? matches.find((candidate) => candidate.iso_3166_1?.toUpperCase() === country) : undefined) ??
    matches[0]
  )
}

function coreFactsOf(
  kind: MediaKind,
  payload: TmdbDetailsResponse,
  details: MediaDetails,
  language: string,
  localizedArtwork: boolean,
): MediaDetailsCoreFacts {
  const original = payload.original_language ?? null
  const languages = logoLanguages(language, original ?? undefined, localizedArtwork)
  const hasPreferredLogo = bestLogo(payload.images?.logos ?? [], languages)?.iso_639_1 === languages[0]
  return {
    kind,
    id: details.id,
    title: details.title,
    originalTitle: details.originalTitle,
    language: details.language,
    originalLanguageCode: original,
    genres: details.genres,
    ids: details.ids,
    collectionId: kind === 'movie' ? (payload.belongs_to_collection?.id ?? null) : null,
    directorId: details.directorId,
    logoUrl: details.logoUrl,
    hasPreferredLogo,
    releaseYear: details.releaseYear,
    ...(kind === 'movie' && payload.release_dates ? { releases: toMovieReleases(payload) } : {}),
  }
}

function toSeasonDetails(seriesId: number, item: TmdbSeasonDetailsResponse): MediaSeasonDetails {
  const summary = toSeasonSummary(item)
  if (!summary) {
    throw new Error('TMDB season response is missing required fields.')
  }

  return {
    ...summary,
    seriesId,
    episodes: (item.episodes ?? [])
      .filter((episode): episode is TmdbEpisode & { id: number; episode_number: number; name: string } =>
        Boolean(episode.id && episode.episode_number && episode.name),
      )
      .map((episode) => ({
        id: episode.id,
        episodeNumber: episode.episode_number,
        title: episode.name,
        overview: episode.overview || '',
        stillUrl: episode.still_path ? `${TMDB_IMAGE_BASE}/w300${episode.still_path}` : null,
        airDate: episode.air_date ?? null,
        runtime: typeof episode.runtime === 'number' && episode.runtime > 0 ? formatRuntime(episode.runtime) : null,
        rating: typeof episode.vote_average === 'number' ? episode.vote_average : null,
      })),
  }
}

function toSeasonSummaries(seasons: TmdbSeason[]): MediaSeasonSummary[] {
  return seasons
    .map(toSeasonSummary)
    .filter((season): season is MediaSeasonSummary => season !== null)
    .sort((a, b) => a.seasonNumber - b.seasonNumber)
}

function toSeasonSummary(season: TmdbSeason): MediaSeasonSummary | null {
  if (!season.id || typeof season.season_number !== 'number' || !season.name) {
    return null
  }

  return {
    id: season.id,
    seasonNumber: season.season_number,
    title: season.name,
    overview: season.overview || '',
    posterUrl: season.poster_path ? `${TMDB_IMAGE_BASE}/w342${season.poster_path}` : null,
    airDate: season.air_date ?? null,
    episodeCount: typeof season.episode_count === 'number' ? season.episode_count : null,
    rating: typeof season.vote_average === 'number' ? season.vote_average : null,
  }
}

function toMediaResults(
  kind: MediaKind,
  results: TmdbSearchResult[],
  genreMap: Map<number, string>,
): MediaSearchItem[] {
  return results
    .map((item) => toMediaSearchItem({ ...item, media_type: kind }, genreMap))
    .filter((item): item is MediaSearchItem => item !== null)
    .slice(0, 12)
}

function toWatchInfo(
  payload: TmdbDetailsResponse['watch/providers'],
  region: string,
  clickouts: Map<string, string>,
): MediaWatchInfo | null {
  const item = payload?.results?.[region]
  if (!item?.link) return null

  const allGroups: MediaWatchProviderGroup[] = [
    { type: 'stream', providers: toWatchProviders(item.flatrate, clickouts) },
    { type: 'free', providers: toWatchProviders(item.free, clickouts) },
    { type: 'ads', providers: toWatchProviders(item.ads, clickouts) },
    { type: 'rent', providers: toWatchProviders(item.rent, clickouts) },
    { type: 'buy', providers: toWatchProviders(item.buy, clickouts) },
  ]
  const groups = allGroups.filter((group) => group.providers.length > 0)

  return groups.length > 0 ? { region, link: item.link, groups } : { region, link: item.link, groups: [] }
}

function toWatchProviders(providers: TmdbWatchProvider[] | undefined, clickouts: Map<string, string>) {
  return (providers ?? [])
    .filter((provider): provider is TmdbWatchProvider & { provider_id: number; provider_name: string } =>
      Boolean(provider.provider_id && provider.provider_name),
    )
    .sort((a, b) => (a.display_priority ?? 0) - (b.display_priority ?? 0))
    .slice(0, 8)
    .map((provider) => ({
      id: provider.provider_id,
      name: provider.provider_name,
      logoUrl: provider.logo_path ? `${TMDB_IMAGE_BASE}/w92${provider.logo_path}` : null,
      url: clickouts.get(normalizeProviderName(provider.provider_name)) ?? null,
    }))
}

function normalizeProviderName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function parseWatchClickouts(html: string): Map<string, string> {
  const clickouts = new Map<string, string>()
  const anchorPattern = /<a\b[^>]*href="([^"]+)"[^>]*title="(?:Watch|Rent|Buy|Stream)\s+[^"]+?\s+on\s+([^"]+)"[^>]*>/gi
  let match = anchorPattern.exec(html)

  while (match) {
    const [, rawUrl, rawProvider] = match
    const provider = decodeHtmlEntity(rawProvider ?? '').trim()
    const url = decodeHtmlEntity(rawUrl ?? '').trim()
    if (provider && url) {
      const key = normalizeProviderName(provider)
      if (!clickouts.has(key)) clickouts.set(key, url)
    }
    match = anchorPattern.exec(html)
  }

  return clickouts
}

function decodeHtmlEntity(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function toMediaVideos(videos: TmdbVideo[]): MediaVideo[] {
  return videos
    .filter((video): video is TmdbVideo & { key: string; name: string; site: string; type: string } =>
      Boolean(video.key && video.name && video.site && video.type),
    )
    .sort((a, b) => Number(Boolean(b.official)) - Number(Boolean(a.official)))
    .slice(0, 8)
    .map((video) => ({
      key: video.key,
      name: video.name,
      site: video.site,
      type: video.type,
      official: Boolean(video.official),
      url: getVideoUrl(video.site, video.key),
    }))
}

function getVideoUrl(site: string, key: string): string {
  if (site.toLowerCase() === 'youtube') return `https://www.youtube.com/watch?v=${encodeURIComponent(key)}`
  if (site.toLowerCase() === 'vimeo') return `https://vimeo.com/${encodeURIComponent(key)}`
  return `https://www.themoviedb.org/video/play?key=${encodeURIComponent(key)}`
}

function toMediaImages(images: TmdbDetailsResponse['images']): MediaImage[] {
  return [
    ...toTypedImages('backdrop', images?.backdrops ?? []),
    ...toTypedImages('poster', images?.posters ?? []),
    ...toTypedImages('logo', images?.logos ?? []),
  ].slice(0, 18)
}

function toTypedImages(type: MediaImage['type'], images: TmdbImage[]): MediaImage[] {
  return images
    .filter((image): image is TmdbImage & { file_path: string } => Boolean(image.file_path))
    .sort((a, b) => (b.vote_average ?? 0) - (a.vote_average ?? 0))
    .slice(0, type === 'backdrop' ? 8 : 5)
    .map((image) => ({
      type,
      url: `${TMDB_IMAGE_BASE}/${type === 'poster' ? 'w342' : 'w780'}${image.file_path}`,
      width: typeof image.width === 'number' ? image.width : null,
      height: typeof image.height === 'number' ? image.height : null,
    }))
}

function toMovieReleaseInfo(payload: TmdbDetailsResponse['release_dates']): MediaReleaseInfo | null {
  const region = payload?.results?.find((item) => item.iso_3166_1 === DEFAULT_WATCH_REGION) ?? payload?.results?.[0]
  const release = region?.release_dates?.find((item) => item.certification) ?? region?.release_dates?.[0]
  if (!release) return null
  return {
    certification: release.certification?.trim() || null,
    releaseDate: release.release_date ? release.release_date.slice(0, 10) : null,
  }
}

function toTvReleaseInfo(payload: TmdbDetailsResponse['content_ratings']): MediaReleaseInfo | null {
  const rating = payload?.results?.find((item) => item.iso_3166_1 === DEFAULT_WATCH_REGION) ?? payload?.results?.[0]
  if (!rating?.rating) return null
  return {
    certification: rating.rating,
    releaseDate: null,
  }
}

function getAliasTitles(item: TmdbDetailsResponse, searchItem: MediaSearchItem): string[] {
  const values = new Set<string>()
  const add = (value: string | undefined) => {
    const normalized = value?.trim()
    if (normalized && normalized !== searchItem.title && normalized !== searchItem.originalTitle) {
      values.add(normalized)
    }
  }

  for (const title of item.alternative_titles?.titles ?? []) {
    add(title.title)
  }
  for (const title of item.alternative_titles?.results ?? []) {
    add(title.title)
  }

  return [...values].slice(0, 6)
}

function getEnglishTitle(kind: MediaKind, item: TmdbDetailsResponse, searchItem: MediaSearchItem): string | null {
  const translation = item.translations?.translations?.find((candidate) => candidate.iso_639_1 === 'en')
  const title = (kind === 'movie' ? translation?.data?.title : translation?.data?.name)?.trim()
  if (!title || title === searchItem.originalTitle) return null
  return title
}

function getCrewNames(crew: TmdbCredit[] | undefined, jobs: string[]): string[] {
  const names = new Set<string>()
  for (const credit of crew ?? []) {
    if (credit.name && credit.job && jobs.includes(credit.job)) {
      names.add(credit.name)
    }
  }
  return [...names]
}

function getCrewIds(crew: TmdbCredit[] | undefined, jobs: string[]): number[] {
  return (crew ?? [])
    .filter(
      (credit): credit is TmdbCredit & { id: number } =>
        typeof credit.id === 'number' && Boolean(credit.job && jobs.includes(credit.job)),
    )
    .map((credit) => credit.id)
}

function pickUnlocalizedPoster(item: TmdbDetailsResponse): string | null {
  const original = item.original_language
  const rank = (poster: TmdbImage) =>
    poster.iso_639_1 === original ? 0 : poster.iso_639_1 === 'en' ? 1 : poster.iso_639_1 ? 3 : 2
  const best = (item.images?.posters ?? [])
    .filter((poster): poster is TmdbImage & { file_path: string } => Boolean(poster.file_path))
    .sort((a, b) => rank(a) - rank(b) || (b.vote_average ?? 0) - (a.vote_average ?? 0))[0]
  return best ? `${TMDB_IMAGE_BASE}/w342${best.file_path}` : null
}

function logoLanguages(language: string, originalLanguage: string | undefined, localizedArtwork = true): string[] {
  const wanted = [localizedArtwork ? language.slice(0, 2) : null, originalLanguage, 'en']
  return [...new Set(wanted.filter((code): code is string => Boolean(code)))]
}

function bestLogo(logos: TmdbImage[], languages: string[]): (TmdbImage & { file_path: string }) | undefined {
  const rank = (logo: TmdbImage) => {
    const index = languages.indexOf(logo.iso_639_1 ?? '')
    return index === -1 ? languages.length : index
  }
  return logos
    .filter((logo): logo is TmdbImage & { file_path: string } => Boolean(logo.file_path))
    .sort((a, b) => rank(a) - rank(b) || (b.vote_average ?? 0) - (a.vote_average ?? 0))[0]
}

function pickLogo(logos: TmdbImage[], languages: string[]): string | null {
  const best = bestLogo(logos, languages)
  return best ? `${TMDB_IMAGE_BASE}/w500${best.file_path}` : null
}

async function fetchOriginalLanguageLogo(
  target: TmdbClientTarget,
  endpoint: 'movie' | 'tv',
  id: number,
  facts: MediaDetailsCoreFacts,
  language: string,
  localizedArtwork: boolean,
): Promise<string | null> {
  const original = facts.originalLanguageCode
  const fetched = new Set([language.slice(0, 2), 'en'])
  if (!original || fetched.has(original) || facts.hasPreferredLogo) return null
  const url = new URL(`${target.baseUrl}/${endpoint}/${id}/images`)
  url.searchParams.set('include_image_language', original)
  const extra = await fetchTmdb(target, url)
    .then(async (response) => ((await response.json()) as { logos?: TmdbImage[] }).logos ?? [])
    .catch(() => [] as TmdbImage[])
  const matching = extra.filter((logo) => logo.iso_639_1 === original)
  if (!matching.length) return null
  return pickLogo(matching, logoLanguages(language, original, localizedArtwork))
}

function getCreatorNames(item: TmdbDetailsResponse): string[] {
  return (item.created_by ?? []).map((creator) => creator.name).filter((name): name is string => Boolean(name))
}

function toMediaCredits(cast: TmdbCredit[]): MediaCredit[] {
  return cast
    .filter((credit): credit is TmdbCredit & { id: number; name: string } => Boolean(credit.id && credit.name))
    .map((credit) => ({
      id: credit.id,
      name: credit.name,
      role: credit.character || 'Cast',
      portraitUrl: credit.profile_path ? `${TMDB_IMAGE_BASE}/w342${credit.profile_path}` : null,
    }))
}

function formatRuntime(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  if (hours === 0) return `${remainingMinutes}m`
  if (remainingMinutes === 0) return `${hours}h`
  return `${hours}h ${remainingMinutes}m`
}

export function createTmdbMediaProvider(
  metadataCloud?: MetadataCloud,
  metadataOrigin?: MetadataDestination,
): MediaProvider {
  const genreReads: GenreReads = new Map()
  const withReads = <T extends TmdbClientTarget>(source: T): T => ({
    ...source,
    [GENRE_READS]: genreReads,
    metadataOrigin,
  })
  return {
    ...tmdbMediaProvider,
    season: (source, id, season) => tmdbMediaProvider.season(withReads(source), id, season),
    searchPeople: (source, query) => tmdbMediaProvider.searchPeople(withReads(source), query),
    schedule: (source, kind, id, range) => tmdbMediaProvider.schedule(withReads(source), kind, id, range),
    imdbId: (source, kind, id) => tmdbMediaProvider.imdbId(withReads(source), kind, id),
    findByImdbId: (source, id) => tmdbMediaProvider.findByImdbId(withReads(source), id),
    list: (source, id) => tmdbMediaProvider.list(withReads(source), id),
    probe: (source) => tmdbMediaProvider.probe(withReads(source)),
    search: (source, query) => tmdbMediaProvider.search(withReads(source), query),
    searchPage: (source, input) => tmdbMediaProvider.searchPage(withReads(source), input),
    chartPage: (source, input) => tmdbMediaProvider.chartPage(withReads(source), input),
    trending: (source) => tmdbMediaProvider.trending(withReads(source)),
    popular: (source, kind) => tmdbMediaProvider.popular(withReads(source), kind),
    discover: (source, input) => tmdbMediaProvider.discover(withReads(source), input),
    genres: (source, kind) => tmdbMediaProvider.genres(withReads(source), kind),
    summary: (source, kind, id) => tmdbMediaProvider.summary(withReads(source), kind, id),
    summaries: (source, titles) =>
      readCardSummaries(tmdbReads(toTarget(withReads(source)), metadataCloud), source, titles),
    details: (source, kind, id, watchRegion) => tmdbMediaProvider.details(withReads(source), kind, id, watchRegion),
    titleExtras: (source, kind, id, facts) => tmdbMediaProvider.titleExtras(withReads(source), kind, id, facts),
    titleFacts: (source, kind, id) => tmdbMediaProvider.titleFacts(withReads(source), kind, id),
    seasons: (source, id) => tmdbMediaProvider.seasons(withReads(source), id),
    collection: (source, id) => tmdbMediaProvider.collection(withReads(source), id),
    personCredits: (source, id) => tmdbMediaProvider.personCredits(withReads(source), id),
    schedules: (source, reads) =>
      readSchedules(tmdbReads(toTarget(withReads(source)), metadataCloud), source.language, reads),
    romajiTitles: (source, tmdbId) => getRomajiTitles(withReads(source), tmdbId),
  }
}

export const tmdbMediaProvider: MediaProvider = {
  search: (source, query) => searchMedia(source, query, source.language),
  searchPage: (source, input) => searchCatalogPage(source, source.language, input),
  chartPage: (source, input) => readChartPage(source, source.language, input),
  trending: (source) => getTrendingMedia(source, source.language),
  popular: (source, kind) => getPopularMedia(source, kind, source.language),
  discover: (source, input) => discoverMedia(source, { ...input, language: source.language }),
  genres: (source, kind) => listMediaGenres(source, kind, source.language),
  summary: (source, kind, id) => getMediaSummary(source, kind, id, source.language),
  details: (source, kind, id, watchRegion) => getMediaDetails(source, kind, id, source.language, watchRegion),
  titleExtras: (source, kind, id, facts) => getTitleExtras(source, kind, id, source.language, undefined, facts),
  titleFacts: (source, kind, id) => getTitleFacts(source, kind, id, source.language),
  seasons: (source, id) => getSeriesSeasons(source, id, source.language),
  season: (source, id, seasonNumber) => getSeasonDetails(source, id, seasonNumber, source.language),
  personCredits: (source, id) => getPersonCredits(source, id, source.language),
  searchPeople: (source, query) => searchPeople(source, query, source.language),
  collection: (source, id) => getCollection(source, id, source.language),
  watchClickouts: (kind, id, watchRegion) => getWatchClickouts(kind, id, watchRegion),
  schedule: (source, kind, id, range) => getMediaSchedule(source, kind, id, range, source.language),
  romajiTitles: (source, tmdbId) => getRomajiTitles(source, tmdbId),
  imdbId: (source, kind, id) => getImdbId(source, kind, id),
  findByImdbId: (source, imdbId) => findByImdbId(source, imdbId),
  list: (source, id) => getList(source, id),
  async probe(target) {
    const { baseUrl, auth, metadataOrigin } = toTarget(target)
    const url = `${baseUrl}/configuration`
    const response = await fetchMetadata(metadataOrigin, url, tmdbRequestOptions(auth?.apiKey))
    await throwIfMetadataBusy(response, url, metadataOrigin)
    if (!response.ok) throw new Error(`TMDB request failed: ${response.status}`)
  },
}
