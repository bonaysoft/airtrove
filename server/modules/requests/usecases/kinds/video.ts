import { readEpisode } from '@server/kernel/domain/media-file'
import type { AcquisitionKind, DownloadRecord } from '@server/modules/acquisition'
import { describeSeason, type LibraryKind, movieKey, seasonKey } from '@server/modules/library'
import { resolveSourceTarget } from '@server/modules/metadata'
import { isPro } from '@server/modules/platform'
import { type FulfilmentRules, isUpgrade, type VideoTier } from '@shared/fulfilment-rules'
import { buildTmdbMediaKey, parseTmdbMediaKey } from '@shared/media-key'
import type { WantedEpisodes } from '@shared/types/acquisition'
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
  if (inFlight.some((download) => comingEpisodes(download, seasonNumber) === null)) {
    await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
    return { kind: 'skipped' }
  }
  const coming = new Set(inFlight.flatMap((download) => comingEpisodes(download, seasonNumber) ?? []))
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

  // [spec: requests/season-share-episodes]
  let wanted = missing.map((episode) => episode.episodeNumber)
  const want = (numbers: number[]): WantedEpisodes => ({ seasonNumber, episodeNumbers: numbers })
  const seasonPlan = await acquisition.searchPlan(deps, request, { bookFormat: 'ebook' })
  const shares = await run.seasonShares(seasonPlan, want(wanted))
  const transferIds: string[] = []
  if (shares) {
    const routes = [
      ...shares.transferable.map((pick) => ({ pick, route: 'same-disk' as const })),
      ...shares.crossDisk.map((pick) => ({ pick, route: 'cross-disk' as const })),
    ]
    for (const { pick, route } of routes) {
      if (wanted.length === 0) break
      const single = readEpisode(pick.release.title)
      if (single && !wanted.includes(single.episodeNumber)) continue
      const moved = await run.transferEpisodes(pick, route, shares, want(wanted))
      if (!moved || moved.episodeNumbers.length === 0) continue
      transferIds.push(moved.transferId)
      wanted = wanted.filter((number) => !moved.episodeNumbers.includes(number))
    }
  }
  const transferred = transferIds.length > 0 ? { transferIds } : {}
  if (wanted.length === 0) {
    await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
    await run.completeIfHeld()
    return { kind: 'started', downloadIds: [], ...transferred }
  }

  const readable = { shares: shares?.readable ?? [], origins: shares?.origins ?? new Map() }
  // [spec: requests/season-pack-waits]
  const whole = held.size === 0 && coming.size === 0 && transferIds.length === 0
  if (whole && wanted.length === season.episodes.length && !nextAirDate) {
    const found = await run.search(seasonPlan, undefined, readable)
    if (found.outcome.choice) {
      const download = await run.start(found, `${now}:pack`, want(wanted))
      await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
      return { kind: 'started', downloadIds: [download.id], ...transferred }
    }
  }
  const started: string[] = []
  const taken = new Set<string>()
  for (const number of wanted.slice(0, EPISODES_PER_RUN)) {
    if (!wanted.includes(number)) continue
    const plan = await acquisition.searchPlan(deps, request, {
      episode: { number, episodeCount: season.episodes.length },
      bookFormat: 'ebook',
    })
    const found = await run.search(plan, undefined, { ...readable, packs: whole })
    const choice = found.outcome.choice
    if (!choice || taken.has(choice.release.id)) continue
    taken.add(choice.release.id)
    // ! A pack, a share's whole season or a torrent's, fetches every episode still wanted in one download.
    const covers = readEpisode(choice.release.title) === null ? wanted : [number]
    started.push((await run.start(found, `${now}:e${number}`, want(covers))).id)
    wanted = wanted.filter((other) => !covers.includes(other))
  }
  if (started.length > 0 || transferIds.length > 0) {
    await run.note({ fulfilment: null, fulfilmentMessage: null, ...searched })
    return { kind: 'started', downloadIds: started, ...transferred }
  }
  const fetchedBefore = downloads.length > 0 || held.size > 0
  await run.note({
    fulfilment: fetchedBefore ? null : 'waiting',
    fulfilmentMessage: fetchedBefore ? null : 'no-release',
    ...searched,
  })
  return fetchedBefore ? { kind: 'skipped' } : { kind: 'waiting', message: 'no-release' }
}

function comingEpisodes(download: DownloadRecord, seasonNumber: number): number[] | null {
  const wanted = download.spec.episodes
  if (wanted) return wanted.seasonNumber === seasonNumber ? wanted.episodeNumbers : []
  const single = readEpisode(download.spec.title ?? '')
  return single ? [single.episodeNumber] : null
}

function upgradeTiers(rules: FulfilmentRules, current: VideoTier | null): FulfilmentRules['video']['tiers'] {
  const order = ['2160p-hdr', '2160p', '1080p', '720p'] as const
  const ceiling = order.indexOf(rules.automation.upgradeCeiling.video)
  const have = current ? order.indexOf(current) : order.length
  const tiers = order.slice(ceiling, have) as VideoTier[]
  return (tiers.length > 0 ? tiers : [rules.automation.upgradeCeiling.video]) as FulfilmentRules['video']['tiers']
}
