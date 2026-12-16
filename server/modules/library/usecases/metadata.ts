import { MetadataBusyError } from '@server/kernel/errors'
import type { AddonTarget, MediaDetailsCoreFacts, SourceTarget } from '@server/modules/metadata'
import {
  ADDON_NAMES,
  addonRecords,
  addonSources,
  addonTarget,
  bangumiSource,
  enabledAddons,
  fanartTarget,
  getAppRuntimeConfig,
  type KeyedAddonId,
  MusicProviderError,
  metadataCooldownUntil,
  noteMetadataBusy,
  resolveSourceTarget,
  servedByAirMeta,
} from '@server/modules/metadata'
import { notify } from '@server/modules/notifications'
import { type QueuedBackgroundTask, queueBackgroundTask } from '@server/modules/platform'
import type { MemberMetadataPreferences, MetadataSample, MetadataSampleProvider } from '@shared/types/library'
import type {
  MediaExternalRating,
  MediaSourceKind,
  MetadataPreferences,
  MetadataRefreshInterval,
} from '@shared/types/metadata'
import type { LibraryDeps } from './deps'
import { refreshItemCards } from './item-refresh'

const SAMPLE_MOVIE = { tmdbId: 693134, imdbId: 'tt15239678' }
const SAMPLE_BANGUMI_ID = 400602
const SAMPLE_SERIES = { title: 'Severance', imdbId: 'tt11280740' }
const SAMPLE_ANIME = { title: 'Frieren', tmdbId: 209867 }

const REFRESH_INTERVAL_MS: Record<MetadataRefreshInterval, number> = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  monthly: 30 * 24 * 60 * 60 * 1000,
}
const REFRESH_BATCH_LIMIT = 40

const DEFAULT_METADATA_PREFERENCES: MetadataPreferences = {
  language: null,
  localizedArtwork: true,
  refreshInterval: 'weekly',
  lastRefreshedAt: null,
  refreshRequestedAt: null,
}

export async function getMetadataPreferences(deps: LibraryDeps): Promise<MetadataPreferences> {
  return (await deps.siteSettings.get('metadata_preferences')) ?? { ...DEFAULT_METADATA_PREFERENCES }
}

export async function updateMetadataPreferences(
  deps: LibraryDeps,
  patch: Partial<MetadataPreferences>,
): Promise<MetadataPreferences> {
  const next = { ...(await getMetadataPreferences(deps)), ...patch }
  await deps.siteSettings.set('metadata_preferences', next, Date.now())
  return next
}

export async function getMemberMetadataPreferences(
  deps: LibraryDeps,
  userId: string,
): Promise<MemberMetadataPreferences> {
  return { language: await deps.userSettings.get(userId, 'metadata_language') }
}

export async function setMemberMetadataPreferences(
  deps: LibraryDeps,
  userId: string,
  preferences: MemberMetadataPreferences,
): Promise<MemberMetadataPreferences> {
  await deps.userSettings.set(userId, 'metadata_language', preferences.language, Date.now())
  return preferences
}

export async function requestMetadataRefresh(deps: LibraryDeps, now = Date.now()): Promise<QueuedBackgroundTask> {
  await updateMetadataPreferences(deps, { refreshRequestedAt: new Date(now).toISOString() })
  return queueBackgroundTask(deps, 'refresh-library-metadata', now)
}

export async function refreshLibraryMetadata(
  deps: LibraryDeps,
  _credentialsSecret: string,
  now = new Date(),
): Promise<{ refreshed: number; failed: number }> {
  const preferences = await getMetadataPreferences(deps)
  const requested = preferences.refreshRequestedAt ? Date.parse(preferences.refreshRequestedAt) : 0
  const notBefore = (interval: MetadataRefreshInterval) =>
    Math.max(now.getTime() - REFRESH_INTERVAL_MS[interval], requested)
  const { refreshed, failed, due } = await refreshItemCards(
    deps,
    { before: notBefore(preferences.refreshInterval), dailyBefore: notBefore('daily') },
    REFRESH_BATCH_LIMIT,
  )
  if (due < REFRESH_BATCH_LIMIT && failed === 0 && refreshed === due) {
    await updateMetadataPreferences(deps, { lastRefreshedAt: now.toISOString() })
    const previous = preferences.lastRefreshedAt ? Date.parse(preferences.lastRefreshedAt) : 0
    if (requested > previous) {
      await notify(deps, {
        event: 'metadata-refresh-finished',
        onceKey: `metadata-refresh-finished:${preferences.refreshRequestedAt}`,
        payload: {},
      })
    }
  }
  return { refreshed, failed }
}

export async function readMetadataSample(
  deps: LibraryDeps,
  provider: MetadataSampleProvider,
  language?: string,
): Promise<MetadataSample> {
  const started = Date.now()
  try {
    const sample = await readSample(deps, provider, language)
    const latencyMs = Date.now() - started
    return { ok: true, provider, ...sample, latencyMs }
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
    return {
      ok: false,
      provider,
      message: error instanceof Error && error.message ? error.message : 'The read failed.',
      latencyMs: Date.now() - started,
    }
  }
}

type SampleBody = Omit<Extract<MetadataSample, { ok: true }>, 'ok' | 'provider' | 'latencyMs'>

async function readSample(deps: LibraryDeps, provider: MetadataSampleProvider, language?: string): Promise<SampleBody> {
  switch (provider) {
    case 'tmdb': {
      const source = await resolveSourceTarget(deps, 'tmdb', language)
      const item = await deps.mediaProvider.summary(source, 'movie', SAMPLE_MOVIE.tmdbId)
      return {
        title: source.originalLanguage ? item.originalTitle : item.title,
        subtitle: item.releaseYear,
        imageUrl: item.posterUrl,
        imageShape: 'poster',
        connection: await sourceConnection(deps, 'tmdb'),
        language: source.originalLanguage ? 'original' : source.language,
      }
    }
    case 'omdb':
    case 'mdblist': {
      const target = await sampleTarget(deps, provider)
      const { title, ratings } =
        provider === 'omdb'
          ? await deps.metadataAddons.omdbRatings(target, SAMPLE_MOVIE.imdbId)
          : await deps.metadataAddons.mdblistRatings(target, 'movie', SAMPLE_MOVIE.imdbId)
      return {
        title: title ?? SAMPLE_MOVIE.imdbId,
        subtitle: ratings.map((rating) => rating.value).join(' · ') || null,
        imageUrl: null,
        imageShape: 'poster',
        connection: null,
        language: null,
      }
    }
    case 'fanart': {
      const target = await fanartTarget(deps)
      if (!target) throw new Error('AirMeta does not serve fanart.tv and no instance key is set.')
      const source = await resolveSourceTarget(deps, 'tmdb', language).catch(() => null)
      const logo = await deps.metadataAddons.fanartLogo(
        target,
        { kind: 'movie', tmdbId: SAMPLE_MOVIE.tmdbId },
        artworkLanguage(source),
      )
      if (!logo) throw new Error('fanart.tv has no logo for the sample title.')
      return {
        title: 'Dune: Part Two',
        subtitle: null,
        imageUrl: logo,
        imageShape: 'logo',
        connection: null,
        language: null,
      }
    }
    case 'bangumi': {
      const subject = await deps.metadataAddons.bangumiSubject(await bangumiSource(deps), SAMPLE_BANGUMI_ID)
      return {
        title: subject.nameCn ?? subject.name,
        subtitle: subject.score ? String(subject.score) : null,
        imageUrl: subject.imageUrl,
        imageShape: 'poster',
        connection: null,
        language: null,
      }
    }
    case 'airmeta': {
      if (!deps.musicCharts) throw new MusicProviderError('The deezer chart is unavailable.', 503, 'CHART_UNAVAILABLE')
      const [top] = (await deps.musicCharts.chart({ page: 1, pageSize: 1, genreId: 0, kind: 'albums' })).results
      if (!top) throw new Error('The chart has no entries.')
      return plainSample(top.title, top.artist, top.thumbnailUrl, 'square')
    }
    case 'tvmaze': {
      const sources = await keylessSample(deps, 'tvmaze')
      const times = await deps.airTimes.airTimes(sources.tvmaze as string, { tvdb: null, imdb: SAMPLE_SERIES.imdbId })
      const first = [...times.values()].sort()[0]
      if (!first) throw new Error('TVmaze has no air times for the sample series.')
      return plainSample(SAMPLE_SERIES.title, first.slice(0, 10), null, 'poster')
    }
    case 'anizip': {
      const sources = await keylessSample(deps, 'anizip')
      const airing = await deps.animeEpisodes.airing(sources.anizip as string, SAMPLE_ANIME.tmdbId, 1)
      if (!airing) throw new Error('ani.zip has no mapping for the sample anime.')
      return plainSample(SAMPLE_ANIME.title, airing.date, null, 'poster')
    }
  }
}

function plainSample(
  title: string,
  subtitle: string | null,
  imageUrl: string | null,
  imageShape: SampleBody['imageShape'],
): SampleBody {
  return { title, subtitle, imageUrl, imageShape, connection: null, language: null }
}

async function keylessSample(deps: LibraryDeps, id: Parameters<typeof addonSources>[1]) {
  const sources = await addonSources(deps, id, { evenIfOff: true })
  if (!sources) throw new Error(`AirMeta does not serve ${ADDON_NAMES[id]} now.`)
  return sources
}

async function sourceConnection(deps: LibraryDeps, kind: MediaSourceKind) {
  return (await getAppRuntimeConfig(deps))[kind].connection
}

async function sampleTarget(deps: LibraryDeps, id: KeyedAddonId): Promise<AddonTarget> {
  const [records, served] = await Promise.all([addonRecords(deps), servedByAirMeta(deps)])
  const target = addonTarget(deps, id, records.get(id)?.apiKey ?? null, served.has(id))
  if (!target) throw new Error(`${ADDON_NAMES[id]} API key is missing.`)
  return target
}

function artworkLanguage(source: SourceTarget | null): string | null {
  if (!source || source.localizedArtwork === false || source.originalLanguage) return null
  return source.language.slice(0, 2)
}

export interface MediaExtrasEnrichment {
  externalRatings: MediaExternalRating[]
  logoUrl: string | null
  title: string | null
}

type EnrichmentFacts = Pick<
  MediaDetailsCoreFacts,
  'kind' | 'id' | 'title' | 'originalTitle' | 'language' | 'genres' | 'ids' | 'logoUrl'
>

export async function enrichMediaExtras(
  deps: LibraryDeps,
  facts: EnrichmentFacts,
  fallbackLogoUrl: string | null,
  source: SourceTarget,
): Promise<MediaExtrasEnrichment> {
  const { targets, bangumi: bangumiTarget } = await enabledAddons(deps)
  const imdbId = targets.omdb || targets.mdblist ? facts.ids.imdb : null
  const existingLogoUrl = fallbackLogoUrl ?? facts.logoUrl
  const [omdb, mdblist, fanart, bangumi] = await Promise.all([
    targets.omdb && imdbId ? deps.metadataAddons.omdbRatings(targets.omdb, imdbId).catch(() => null) : null,
    targets.mdblist && imdbId
      ? deps.metadataAddons
          .mdblistRatings(targets.mdblist, facts.kind === 'movie' ? 'movie' : 'show', imdbId)
          .catch(() => null)
      : null,
    targets.fanart && !existingLogoUrl ? fanartLogo(deps, targets.fanart, facts, source) : null,
    bangumiTarget && isAnime(facts)
      ? deps.metadataAddons.bangumiSearch(bangumiTarget, facts.originalTitle).catch(() => null)
      : null,
  ])
  const externalRatings: MediaExternalRating[] = []
  for (const rating of [...(omdb?.ratings ?? []), ...(mdblist?.ratings ?? [])]) {
    if (!externalRatings.some((known) => known.source === rating.source)) externalRatings.push(rating)
  }
  if (bangumi?.score) {
    externalRatings.push({
      source: 'bangumi',
      value: bangumi.score.toFixed(1),
      url: `https://bgm.tv/subject/${bangumi.id}`,
    })
  }
  const title =
    bangumi?.nameCn && source.language.startsWith('zh') && !source.originalLanguage && !hasChinese(facts.title)
      ? bangumi.nameCn
      : null
  return {
    externalRatings,
    logoUrl: fallbackLogoUrl ?? fanart ?? null,
    title,
  }
}

async function fanartLogo(deps: LibraryDeps, target: AddonTarget, facts: EnrichmentFacts, source: SourceTarget) {
  const title =
    facts.kind === 'movie'
      ? ({ kind: 'movie', tmdbId: facts.id } as const)
      : facts.ids.tvdb
        ? ({ kind: 'tv', tvdbId: facts.ids.tvdb } as const)
        : null
  if (!title) return null
  const tracksCooldown = !target.apiKey
  try {
    if (tracksCooldown && (await metadataCooldownUntil(deps, Date.now())) !== null) return null
    return await deps.metadataAddons.fanartLogo(target, title, artworkLanguage(source))
  } catch (error) {
    if (tracksCooldown) await noteMetadataBusy(deps, error, Date.now()).catch(() => false)
    return null
  }
}

const ANIMATION_GENRES = new Set(['Animation', '动画'])

function isAnime(facts: Pick<EnrichmentFacts, 'language' | 'genres'>): boolean {
  return facts.language === 'JA' && facts.genres.some((genre) => ANIMATION_GENRES.has(genre))
}

function hasChinese(value: string): boolean {
  return /[一-鿿]/.test(value) && !/[぀-ヿ]/.test(value)
}
