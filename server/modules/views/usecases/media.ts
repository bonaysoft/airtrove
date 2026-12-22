import { enrichMediaExtras, hasChinese, isAnime, keptChineseTitle } from '@server/modules/library'
import type { MediaDetailsCoreFacts, SourceTarget } from '@server/modules/metadata'
import { bangumiEnabled, type ReaderLanguage, resolveSourceTarget } from '@server/modules/metadata'
import { type ExtrasContext, extrasContextJson } from '@shared/extras-context'
import type { MediaKind } from '@shared/types/common'
import type {
  MediaDetails,
  MediaDiscoverInput,
  MediaDiscoverPage,
  MediaGenre,
  MediaPersonCredits,
  MediaSearchItem,
  MediaSeasonDetails,
  MediaSeasonSummary,
  PersonSearchItem,
} from '@shared/types/metadata'
import type { MediaExtras } from '@shared/types/views'
import type { Deps } from './deps'

export async function searchMedia(deps: Deps, query: string, language?: ReaderLanguage): Promise<MediaSearchItem[]> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return inDisplayLanguage(source, await deps.mediaProvider.search(source, query))
}

export async function getTrendingMedia(deps: Deps, language?: ReaderLanguage): Promise<MediaSearchItem[]> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return inDisplayLanguage(source, await deps.mediaProvider.trending(source))
}

export async function getPopularMedia(
  deps: Deps,
  kind: MediaKind,
  language?: ReaderLanguage,
): Promise<MediaSearchItem[]> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return inDisplayLanguage(source, await deps.mediaProvider.popular(source, kind))
}

export async function discoverMedia(
  deps: Deps,
  input: Omit<MediaDiscoverInput, 'language'> & { language?: ReaderLanguage },
): Promise<MediaDiscoverPage> {
  const { language, ...query } = input
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  const page = await deps.mediaProvider.discover(source, query)
  return { ...page, results: inDisplayLanguage(source, page.results) }
}

export async function listMediaGenres(deps: Deps, kind: MediaKind, language?: ReaderLanguage): Promise<MediaGenre[]> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return deps.mediaProvider.genres(source, kind)
}

export async function getMediaDetails(
  deps: Deps,
  kind: MediaKind,
  id: number,
  watchRegion: string,
  language?: ReaderLanguage,
): Promise<MediaDetails> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  const { coreFacts, ...details } = await deps.mediaProvider.details(source, kind, id, watchRegion)
  let media: MediaDetails = source.originalLanguage
    ? { ...details, title: details.originalTitle || details.title }
    : details
  if (couldUseKeptChineseTitle(source, media) && (await bangumiEnabled(deps))) {
    const kept = await keptChineseTitle(deps, { kind, tmdbId: id })
    if (kept) media = { ...media, title: kept }
  }
  if (!coreFacts) return media
  return {
    ...media,
    extrasContext: extrasContextJson({
      title: media.title,
      originalTitle: coreFacts.originalTitle,
      language: coreFacts.language,
      originalLanguageCode: coreFacts.originalLanguageCode,
      genres: coreFacts.genres,
      imdb: coreFacts.ids.imdb,
      tvdb: coreFacts.ids.tvdb,
      collectionId: coreFacts.collectionId,
      directorId: coreFacts.directorId,
      logoUrl: coreFacts.logoUrl,
      hasPreferredLogo: coreFacts.hasPreferredLogo,
      releaseYear: coreFacts.releaseYear ?? null,
    }),
  }
}

function couldUseKeptChineseTitle(source: SourceTarget, media: MediaDetails): boolean {
  return source.language.startsWith('zh') && !source.originalLanguage && isAnime(media) && !hasChinese(media.title)
}

export function extrasContextFacts(kind: MediaKind, id: number, context: ExtrasContext): MediaDetailsCoreFacts {
  return {
    kind,
    id,
    title: context.title,
    originalTitle: context.originalTitle,
    language: context.language,
    originalLanguageCode: context.originalLanguageCode,
    genres: context.genres,
    ids: { tmdb: String(id), imdb: context.imdb, tvdb: context.tvdb },
    collectionId: context.collectionId,
    directorId: context.directorId,
    logoUrl: context.logoUrl,
    hasPreferredLogo: context.hasPreferredLogo,
    releaseYear: context.releaseYear ?? null,
  }
}

export async function getMediaExtras(
  deps: Deps,
  kind: MediaKind,
  id: number,
  language?: ReaderLanguage,
  facts?: MediaDetailsCoreFacts,
): Promise<MediaExtras> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  const tmdbExtras = await deps.mediaProvider.titleExtras(source, kind, id, facts)
  const enriched = await enrichMediaExtras(deps, tmdbExtras.facts, tmdbExtras.logoUrl, source)
  const collection =
    tmdbExtras.collection && source.originalLanguage
      ? { ...tmdbExtras.collection, parts: inDisplayLanguage(source, tmdbExtras.collection.parts) }
      : tmdbExtras.collection
  const directorFilms = inDisplayLanguage(source, tmdbExtras.directorFilms)
  return {
    collection,
    directorFilms,
    externalRatings: enriched.externalRatings,
    ...(enriched.logoUrl ? { logoUrl: enriched.logoUrl } : {}),
    ...(enriched.title ? { title: enriched.title } : {}),
  }
}

export async function listSeriesSeasons(
  deps: Deps,
  id: number,
  language?: ReaderLanguage,
): Promise<MediaSeasonSummary[]> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return deps.mediaProvider.seasons(source, id)
}

function inDisplayLanguage(source: SourceTarget, items: MediaSearchItem[]): MediaSearchItem[] {
  if (!source.originalLanguage) return items
  return items.map((item) => ({ ...item, title: item.originalTitle || item.title }))
}

export async function getSeasonDetails(
  deps: Deps,
  id: number,
  seasonNumber: number,
  language?: ReaderLanguage,
): Promise<MediaSeasonDetails> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return deps.mediaProvider.season(source, id, seasonNumber)
}

export async function getPersonCredits(deps: Deps, id: number, language?: ReaderLanguage): Promise<MediaPersonCredits> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return deps.mediaProvider.personCredits(source, id)
}

export async function searchPeople(deps: Deps, query: string, language?: ReaderLanguage): Promise<PersonSearchItem[]> {
  const source = await resolveSourceTarget(deps, 'tmdb', language)
  return deps.mediaProvider.searchPeople(source, query)
}

export async function getWatchClickouts(
  deps: Deps,
  kind: MediaKind,
  id: number,
  watchRegion: string,
): Promise<Record<string, string>> {
  return deps.mediaProvider.watchClickouts(kind, id, watchRegion)
}
