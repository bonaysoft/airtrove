import { readEpisode } from '@server/kernel/domain/media-file'
import type { AcquisitionKind } from '@server/modules/acquisition'
import { describeSeason, type LibraryKind, movieKey, seasonKey } from '@server/modules/library'
import { resolveSourceTarget } from '@server/modules/metadata'
import { isPro } from '@server/modules/platform'
import { type FulfilmentRules, isUpgrade, type VideoTier } from '@shared/fulfilment-rules'
import { buildTmdbMediaKey, parseTmdbMediaKey } from '@shared/media-key'
import { RequestItemInvalidError } from '../../errors'
import { ACTIVE_DOWNLOAD, fetchOnce } from './fetch'
import type { FulfilmentOutcome, FulfilmentRun, RequestKind } from './kind'

const EPISODES_PER_RUN = 4

export const VIDEO_PREVIEW_SAMPLE = buildTmdbMediaKey('movie', 467244)

export function createVideoRequestKind(library: LibraryKind, acquisition: AcquisitionKind): RequestKind {
  return {
    id: 'video',
    requestKinds: ['movie', 'tv'],
    preview: { requestKind: 'movie', mediaKey: VIDEO_PREVIEW_SAMPLE },

    requestedItem({ mediaKey, seasonNumber, bookFormat }) {
      const media = parseTmdbMediaKey(mediaKey)
      if (!media) return null
      if (bookFormat) throw new RequestItemInvalidError('Only a book takes a format.')
      if (media.kind === 'movie') {
        if (seasonNumber !== undefined) throw new RequestItemInvalidError('Only a series takes a season.')
        return movieKey(media.tmdbId)
      }
      if (seasonNumber === undefined) throw new RequestItemInvalidError('A series is requested one season at a time.')
      return seasonKey(media.tmdbId, seasonNumber)
    },

    async describeRequested(deps, { mediaKey, seasonNumber }) {
      const media = parseTmdbMediaKey(mediaKey)
      if (!media) throw new RequestItemInvalidError('This item cannot be requested.')
      if (media.kind === 'movie' || seasonNumber === undefined) return library.itemOf(deps, mediaKey)
      const source = await resolveSourceTarget(deps, 'tmdb')
      return describeSeason(
        deps,
        media.tmdbId,
        seasonNumber,
        await deps.mediaProvider.season(source, media.tmdbId, seasonNumber),
      )
    },

    alsoCompletedBy() {
      return []
    },

    async requestPlans(deps, request) {
      return [await acquisition.searchPlan(deps, request, { bookFormat: 'ebook' })]
    },

    async fulfil(run) {
      if (run.request.seasonNumber !== null) return fulfilSeason(acquisition, run)
      return fetchOnce(run, async () => [await acquisition.searchPlan(run.deps, run.request, { bookFormat: 'ebook' })])
    },

    async followUp(run) {
      const { request, rules, now } = run
      if (!(await isPro(run.deps)) || (await this.followUpAt(run)) === null) {
        await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
        return { kind: 'skipped' }
      }
      const current = (request.release?.grade ?? null) as VideoTier | null
      const plan = await acquisition.searchPlan(run.deps, request, { bookFormat: 'ebook' })
      const upgradeRules: FulfilmentRules = { ...rules, video: { ...rules.video, tiers: upgradeTiers(rules, current) } }
      const found = await run.search(plan, upgradeRules)
      const upgrade = found.transferable[0] ?? found.outcome.choice
      if (!upgrade || !isUpgrade(rules, 'video', current, upgrade.grade)) {
        await run.note({
          fulfilment: null,
          fulfilmentMessage: null,
          lastSearchedAt: now,
          nextSearchAt: now + run.interval,
        })
        return { kind: 'skipped' }
      }
      if (found.transferable.length > 0) {
        const taken = await run.take(found)
        if (taken.kind === 'started') return taken
        await run.note({
          fulfilment: null,
          fulfilmentMessage: null,
          lastSearchedAt: now,
          nextSearchAt: now + run.interval,
        })
        return { kind: 'skipped' }
      }
      const download = await run.start(found, `${now}:upgrade`)
      await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
      return { kind: 'started', downloadIds: [download.id] }
    },

    async followUpAt({ request, rules, now, interval }) {
      const current = (request.release?.grade ?? null) as VideoTier | null
      return rules.automation.upgrade && isUpgrade(rules, 'video', current, rules.automation.upgradeCeiling.video)
        ? now + interval
        : null
    },

    downloadCategory() {
      return null
    },
  }
}

async function fulfilSeason(acquisition: AcquisitionKind, run: FulfilmentRun): Promise<FulfilmentOutcome> {
  const { deps, request, now, interval } = run
  const tmdb = parseTmdbMediaKey(request.mediaKey)
  if (!tmdb || request.seasonNumber === null) return { kind: 'skipped' }
  const seasonNumber = request.seasonNumber
  const season = await deps.mediaProvider.season(await resolveSourceTarget(deps, 'tmdb'), tmdb.tmdbId, seasonNumber)
  await describeSeason(deps, tmdb.tmdbId, seasonNumber, season)
  if (await run.completeIfHeld()) return { kind: 'skipped' }
  const today = new Date(now).toISOString().slice(0, 10)
  const aired = season.episodes.filter((episode) => episode.airDate && episode.airDate <= today)
  const nextAirDate =
    season.episodes
      .map((episode) => episode.airDate)
      .filter((date): date is string => Boolean(date && date > today))
      .sort()[0] ?? null
  const held = new Set(
    (await deps.mediaFilesRepo.listByTitles('series', [tmdb.tmdbId], seasonNumber)).flatMap((file) =>
      file.episodeNumber === null ? [] : [file.episodeNumber],
    ),
  )
  const downloads = await run.downloads()
  const inFlight = downloads.filter((download) => ACTIVE_DOWNLOAD.has(download.status))
  const searched = { lastSearchedAt: now, nextSearchAt: now + interval, nextAirDate }
  if (inFlight.some((download) => !readEpisode(download.spec.title ?? ''))) {
    await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
    return { kind: 'skipped' }
  }
  const coming = new Set(inFlight.flatMap((download) => readEpisode(download.spec.title ?? '')?.episodeNumber ?? []))
  const missing = aired.filter((episode) => !held.has(episode.episodeNumber) && !coming.has(episode.episodeNumber))
  if (missing.length === 0) {
    const nothingYet = aired.length === 0 && downloads.length === 0
    await run.note({
      fulfilment: nothingYet ? 'waiting' : null,
      fulfilmentMessage: nothingYet ? 'not-aired' : null,
      ...searched,
    })
    return nothingYet ? { kind: 'waiting', message: 'not-aired' } : { kind: 'skipped' }
  }

  if (missing.length === season.episodes.length && !nextAirDate) {
    const found = await run.search(await acquisition.searchPlan(deps, request, { bookFormat: 'ebook' }))
    if (found.outcome.choice) {
      const download = await run.start(found, `${now}:pack`)
      await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
      return { kind: 'started', downloadIds: [download.id] }
    }
  }
  const started: string[] = []
  for (const episode of missing.slice(0, EPISODES_PER_RUN)) {
    const plan = await acquisition.searchPlan(deps, request, {
      episode: { number: episode.episodeNumber, episodeCount: season.episodes.length },
      bookFormat: 'ebook',
    })
    const found = await run.search(plan)
    if (!found.outcome.choice) continue
    started.push((await run.start(found, `${now}:e${episode.episodeNumber}`)).id)
  }
  if (started.length > 0) {
    await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
    return { kind: 'started', downloadIds: started }
  }
  const fetchedBefore = downloads.length > 0
  await run.note({
    fulfilment: fetchedBefore ? null : 'waiting',
    fulfilmentMessage: fetchedBefore ? null : 'no-release',
    ...searched,
  })
  return fetchedBefore ? { kind: 'skipped' } : { kind: 'waiting', message: 'no-release' }
}

function upgradeTiers(rules: FulfilmentRules, current: VideoTier | null): FulfilmentRules['video']['tiers'] {
  const order = ['2160p-hdr', '2160p', '1080p', '720p'] as const
  const ceiling = order.indexOf(rules.automation.upgradeCeiling.video)
  const have = current ? order.indexOf(current) : order.length
  const tiers = order.slice(ceiling, have) as VideoTier[]
  return (tiers.length > 0 ? tiers : [rules.automation.upgradeCeiling.video]) as FulfilmentRules['video']['tiers']
}
