import { buildTmdbMediaKey } from '@shared/media-key'
import type { MediaDetails, MediaEpisode, MediaSeasonSummary } from '@shared/types/metadata'
import type { SeasonAvailability, TitleAvailability } from '@shared/types/views'
import {
  CalendarClock,
  Check,
  ChevronDown,
  CircleDashed,
  Clock3,
  Download,
  Hourglass,
  type LucideIcon,
  Play,
  Plus,
  Star,
  Video,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import { getTmdbLanguage } from '@/app/i18n'
import { FollowControl } from '@/features/follows/follow-control'
import { RequestRefusal, useRequestComposer } from '@/features/requests/request-composer'
import { mediaFailureMessage } from '@/features/requests/request-status'
import { ExternalRatings } from '@/features/title/external-ratings'
import { FilmMatchDialog } from '@/features/title/film-match-dialog'
import { PlaySplit } from '@/features/title/play-split'
import { Poster, Rail } from '@/features/title/poster'
import { mediaResource, SaveMarkIcon, SaveMarkMenu, saveMarkLabel } from '@/features/title/save-mark'
import { getPrimaryTrailer, VideoPlayerDialog } from '@/features/title/trailer-dialog'
import {
  ActionSibling,
  brandClassName,
  Credits,
  formatRuntime,
  MoreMenu,
  mergeMediaExtras,
  primaryClassName,
  QualityBadge,
  quietClassName,
  StageSkeleton,
  StageTitle,
  stageImage,
  TopBar,
  useStableTitle,
} from '@/routes/title-page'
import { useSeasonAvailability, useTitleAvailability } from '@/shared/lib/hooks/use-availability-queries'
import { useMediaDetails, useMediaExtras, useSeasonDetails } from '@/shared/lib/hooks/use-media-queries'
import { useSeriesPlayback } from '@/shared/lib/hooks/use-playback-queries'
import { useMarkFollowSeen, useSubscriptionOf } from '@/shared/lib/hooks/use-subscription-queries'
import { routeMediaPreview } from '@/shared/lib/media-preview'
import { timeLeft } from '@/shared/lib/players'
import {
  type EpisodeStatus,
  episodePlayback,
  episodeStatus,
  firstHeldSeason,
  hasAired,
  isAiring,
  latestAiredSeason,
  localToday,
  openSeasonRequest,
  orderedSeasons,
  seasonSummary,
  selectedSeason,
  seriesSeasonAction,
  seriesStart,
  watchEpisodePath,
} from '@/shared/lib/series'
import { canPlayInBrowser, percent } from '@/shared/lib/title-action'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { ScrollRow } from '@/shared/ui/scroll-row'
import { Skeleton } from '@/shared/ui/skeleton'
import { TextExcerpt } from '@/shared/ui/text-excerpt'

export function SeriesTitlePage() {
  const { id } = useParams()
  const { i18n, t } = useTranslation()
  const tmdbId = Number(id)
  const valid = Number.isInteger(tmdbId) && tmdbId > 0
  const language = getTmdbLanguage(i18n.language)
  const { state } = useLocation()
  const [searchParams] = useSearchParams()
  const preview = useMemo(() => routeMediaPreview(state, 'tv', tmdbId), [state, tmdbId])
  const details = useMediaDetails('tv', tmdbId, language, 'US', preview)
  const readyForExtras = Boolean(details.data && details.data.id === tmdbId && !details.isPlaceholderData)
  const extras = useMediaExtras('tv', tmdbId, language, {
    enabled: readyForExtras,
    context: details.data?.extrasContext,
  })
  const availability = useTitleAvailability(valid ? buildTmdbMediaKey('tv', tmdbId) : null)
  const merged = details.data ? mergeMediaExtras(details.data, readyForExtras ? extras.data : undefined) : null
  const resetKey = `tv:${tmdbId}:${language}`
  const lockable = !details.isPlaceholderData || details.placeholderLanguage === language
  const { media, onTitlePainted } = useStableTitle(merged, resetKey, lockable)
  const askedSeason = Number(searchParams.get('s') ?? Number.NaN)
  const likelySeason = Number.isInteger(askedSeason)
    ? askedSeason
    : availability.data
      ? (firstHeldSeason(availability.data) ?? 1)
      : -1
  useSeasonDetails(valid ? tmdbId : 0, likelySeason, language)
  const [filmMatchOpen, setFilmMatchOpen] = useState(false)

  if (!valid || (!media && !details.isLoading)) {
    const filmMatches = availability.data?.filmMatches
    return (
      <div className="relative grid min-h-[60vh] place-items-center px-4 pt-[calc(4rem+var(--safe-top))] text-ink-2">
        <TopBar />
        <div className="flex flex-col items-center gap-3">
          <span>{mediaFailureMessage(details.error, t) ?? t('mediaNotFound')}</span>
          {filmMatches?.length ? (
            <button
              type="button"
              className="rounded-lg border border-line px-3 py-1.5 font-medium text-[14px] text-ink hover:border-ink/30"
              onClick={() => setFilmMatchOpen(true)}
            >
              {t('filmMatchWrongSeries')}
            </button>
          ) : null}
        </div>
        {filmMatches?.length ? (
          <FilmMatchDialog
            kind="tv"
            currentId={valid ? tmdbId : 0}
            filmMatches={filmMatches}
            open={filmMatchOpen}
            onOpenChange={setFilmMatchOpen}
          />
        ) : null}
      </div>
    )
  }

  const currentSeason = media
    ? selectedSeason(media.seasons, searchParams.get('s'), availability.data ?? undefined)
    : null

  return (
    <div className="pb-16">
      {media ? (
        <>
          <SeriesStage
            key={resetKey}
            media={media}
            availability={availability.data ?? undefined}
            availabilityLoading={availability.isLoading}
            logoPending={extras.isPending}
            onTitlePainted={onTitlePainted}
            selectedSeasonNumber={currentSeason?.seasonNumber ?? null}
          />
          {details.isPlaceholderData ? (
            <SeasonsSkeleton />
          ) : (
            <>
              <Seasons media={media} availability={availability.data ?? undefined} />
              <SeriesRows media={media} />
            </>
          )}
        </>
      ) : (
        <StageSkeleton />
      )}
    </div>
  )
}

function SeriesStage({
  media,
  availability,
  availabilityLoading,
  logoPending,
  onTitlePainted,
  selectedSeasonNumber,
}: {
  media: MediaDetails
  availability: TitleAvailability | undefined
  availabilityLoading: boolean
  logoPending: boolean
  onTitlePainted: (title: string) => void
  selectedSeasonNumber: number | null
}) {
  const { t } = useTranslation()
  const { requestItem } = useRequestComposer()
  const [trailerOpen, setTrailerOpen] = useState(false)
  const trailer = getPrimaryTrailer(media)
  const airing = isAiring(media)
  const seasonCount = media.seasons.filter((season) => season.seasonNumber > 0).length
  const getSeasons = () => requestItem({ mediaKey: buildTmdbMediaKey('tv', media.id), kind: 'tv', title: media.title })
  const mediaKey = buildTmdbMediaKey('tv', media.id)
  const follow = useSubscriptionOf(mediaKey)
  useMarkFollowSeen(follow)

  return (
    <section
      data-theme="dark"
      className="relative isolate flex min-h-[72vh] items-end bg-ground px-4 pt-[calc(5rem+var(--safe-top))] pb-8 text-ink sm:min-h-[78vh] sm:px-[56px] sm:pb-12"
    >
      {media.backdropUrl ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-20 animate-[stage-reveal_1.6s_cubic-bezier(0.22,1,0.36,1)_both] bg-center bg-cover bg-no-repeat max-sm:bg-[62%_center]"
          style={{ backgroundImage: `url(${stageImage(media.backdropUrl)})` }}
        />
      ) : null}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),var(--ground)_30%,color-mix(in_srgb,var(--ground)_82%,transparent)_55%,color-mix(in_srgb,var(--ground)_15%,transparent)_85%)] sm:bg-[linear-gradient(90deg,color-mix(in_srgb,var(--ground)_92%,transparent),color-mix(in_srgb,var(--ground)_60%,transparent)_38%,transparent_70%),linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_55%,transparent)_26%,transparent_55%)]"
      />
      <TopBar />
      <div className="w-full max-w-[640px]">
        <h1 className="mb-[18px] sm:mb-6">
          <StageTitle
            media={media}
            logoPending={logoPending}
            onPainted={onTitlePainted}
            logoClassName="max-h-[120px] w-[72%] sm:max-h-[150px] sm:w-[min(420px,80%)]"
          />
        </h1>

        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 font-medium text-[15px] text-ink-2 tabular-nums">
          {media.releaseYear ? <span>{media.releaseYear}</span> : null}
          {media.genres.length ? <span>{media.genres.slice(0, 2).join(' · ')}</span> : null}
          {seasonCount ? <span>{t('seasonsCount', { count: seasonCount })}</span> : null}
          {media.rating ? (
            <span className="inline-flex items-center gap-1.5 text-ink">
              <Star className="size-[15px] fill-in-flight text-in-flight" aria-hidden="true" />
              {media.rating.toFixed(1)}
            </span>
          ) : null}
          <ExternalRatings ratings={media.externalRatings} />
          {airing ? <QualityBadge>{t('seriesAiring')}</QualityBadge> : null}
        </div>

        <div className="mt-[26px] flex items-start gap-2 sm:items-center sm:gap-3">
          <SeriesPrimaryAction
            media={media}
            availability={availability}
            loading={availabilityLoading}
            selectedSeasonNumber={selectedSeasonNumber}
            onGet={getSeasons}
          />
          <SaveMarkMenu
            item={mediaResource(media)}
            trigger={(status) => (
              <ActionSibling label={saveMarkLabel(status, t)} pressed={status !== 'none'}>
                <SaveMarkIcon status={status} className="size-[22px]" />
              </ActionSibling>
            )}
          />
          {airing || follow ? (
            <FollowControl subject="series" subjectKey={mediaKey} name={media.title} follow={follow} look="icon" />
          ) : null}
          {trailer ? (
            <ActionSibling label={t('trailer')} className="max-sm:hidden" onClick={() => setTrailerOpen(true)}>
              <Video className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
            </ActionSibling>
          ) : null}
          <MoreMenu
            media={media}
            inLibrary={Boolean(availability?.seasons.length)}
            seasonNumber={selectedSeasonNumber ?? undefined}
            filmMatches={availability?.filmMatches}
          >
            {availability && availability.state !== 'none' ? (
              <DropdownMenuItem className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]" onClick={getSeasons}>
                <Download strokeWidth={1.8} />
                {t('seriesGetSeasons')}
              </DropdownMenuItem>
            ) : null}
          </MoreMenu>
        </div>

        {media.overview ? (
          <TextExcerpt
            text={media.overview}
            title={media.title}
            label={t('textExcerptLabel')}
            className="mt-6 max-w-[60ch]"
            textClassName="text-[15px] leading-[1.65] max-sm:line-clamp-2 sm:text-[17px]"
          />
        ) : null}

        <Credits media={media} />
      </div>
      {trailerOpen && trailer ? <VideoPlayerDialog video={trailer} onClose={() => setTrailerOpen(false)} /> : null}
    </section>
  )
}

function SeriesPrimaryAction({
  media,
  availability,
  loading,
  selectedSeasonNumber,
  onGet,
}: {
  media: MediaDetails
  availability: TitleAvailability | undefined
  loading: boolean
  selectedSeasonNumber: number | null
  onGet: () => void
}) {
  const { t } = useTranslation()
  const held = availability?.state === 'available'
  const heldSeason = held ? firstHeldSeason(availability) : null
  const playback = useSeriesPlayback(held ? media.id : 0)
  const upNext = playback.data?.upNext ?? null
  const season = useSeasonAvailability(media.id, heldSeason)
  const upNextSeason = useSeasonAvailability(media.id, held && upNext ? upNext.seasonNumber : null)
  const selectedAvailability = useSeasonAvailability(
    media.id,
    !held && availability?.state === 'downloading' ? selectedSeasonNumber : null,
  )

  if (
    loading ||
    (held && playback.isLoading) ||
    (heldSeason !== null && season.isLoading) ||
    (held && upNext && upNextSeason.isLoading) ||
    (!held && availability?.state === 'downloading' && selectedSeasonNumber !== null && selectedAvailability.isLoading)
  ) {
    return <Skeleton className="h-[52px] w-48 rounded-xl max-sm:flex-1" />
  }

  const start = seriesStart({
    upNext,
    upNextSeason: upNextSeason.data ?? undefined,
    firstSeasonNumber: heldSeason,
    firstSeason: season.data ?? undefined,
  })
  if (start) {
    const numbers = { season: start.seasonNumber, episode: start.episodeNumber }
    const place = episodePlayback(playback.data?.episodes, start.seasonNumber, start.episodeNumber)
    return (
      <PlaySplit
        version={start.version}
        webPlayable={canPlayInBrowser(start.version)}
        watchHref={watchEpisodePath(media.id, start.seasonNumber, start.episodeNumber, start.version.id)}
        playback={
          place && start.resume ? { ...place, played: false, tracked: true, intro: null, credits: null } : undefined
        }
        label={t(start.resume ? 'seriesResumeEpisode' : 'seriesPlayEpisode', numbers)}
      />
    )
  }

  const action = seriesSeasonAction(availability, selectedSeasonNumber, selectedAvailability.data ?? undefined)
  switch (action.kind) {
    case 'arriving': {
      const share = percent(action.progress)
      return (
        <span title={t('seriesArrivingHint')} className={cn(primaryClassName, quietClassName)}>
          <Download className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          <span className="truncate tabular-nums">
            {share ? `${t('titleArriving')} · ${share}` : t('titleArriving')}
          </span>
        </span>
      )
    }
    case 'awaitingApproval':
      return (
        <span title={t('titleAwaitingApprovalHint')} className={cn(primaryClassName, quietClassName)}>
          <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          {t('titleAwaitingApproval')}
        </span>
      )
    case 'awaitingRelease':
      return (
        <span title={t('titleAwaitingReleaseHint')} className={cn(primaryClassName, quietClassName)}>
          <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          {t('titleAwaitingRelease')}
        </span>
      )
    default:
      return (
        <button type="button" onClick={onGet} className={cn(primaryClassName, brandClassName)}>
          <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
          {t('titleGet')}
        </button>
      )
  }
}

function Seasons({ media, availability }: { media: MediaDetails; availability: TitleAvailability | undefined }) {
  const { t } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const today = localToday()
  const seasons = orderedSeasons(media.seasons)
  if (seasons.length === 0) return null

  const current = selectedSeason(media.seasons, searchParams.get('s'), availability) as MediaSeasonSummary

  const choose = (seasonNumber: number) =>
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params)
        next.set('s', String(seasonNumber))
        return next
      },
      { replace: true, state: { keepScroll: true } },
    )

  const airing = isAiring(media)
  const latest = latestAiredSeason(seasons, today)
  const summaryOf = (season: MediaSeasonSummary) => {
    const summary = seasonSummary(season, availability, today)
    const label = seasonSummaryLabel(summary, t)
    const finished = !airing || season.seasonNumber === 0 || (latest !== null && season.seasonNumber < latest)
    if (summary.kind !== 'some' || !finished || summary.total <= summary.held) return label
    return `${label} · ${t('seriesSeasonMissing', { count: summary.total - summary.held })}`
  }
  const picker =
    seasons.length > 1 ? (
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label={t('seriesSeasonPicker', { season: seasonName(current, t) })}
              className="-ml-2 inline-flex items-center gap-1.5 rounded-[10px] px-2 py-1 font-bold text-[20px] text-ink tracking-[-0.01em] transition-colors hover:bg-glass-hover data-popup-open:bg-glass-hover"
            />
          }
        >
          {seasonName(current, t)}
          <ChevronDown className="size-5 text-ink-2" strokeWidth={2} aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={6} className="max-h-[60vh] min-w-[240px] rounded-xl p-1.5">
          <DropdownMenuRadioGroup value={String(current.seasonNumber)} onValueChange={(value) => choose(Number(value))}>
            {seasons.map((season) => (
              <DropdownMenuRadioItem
                key={season.seasonNumber}
                value={String(season.seasonNumber)}
                className="rounded-lg px-2.5 py-2"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="font-semibold text-[14px] text-ink">{seasonName(season, t)}</span>
                  <span className="text-[12px] text-ink-3 tabular-nums">{summaryOf(season)}</span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : (
      <h2 className="font-bold text-[20px] text-ink tracking-[-0.01em]">{seasonName(current, t)}</h2>
    )

  return (
    <section className="px-4 pt-8 sm:px-[56px] sm:pt-10" aria-label={t('seriesSeasons')}>
      <SeasonEpisodes
        key={current.seasonNumber}
        media={media}
        season={current}
        availability={availability}
        today={today}
        picker={picker}
      />
    </section>
  )
}

function SeasonsSkeleton() {
  return (
    <section className="px-4 pt-8 sm:px-[56px] sm:pt-10" aria-busy="true">
      <Skeleton className="mb-4 h-8 w-32 rounded-[10px] bg-glass" />
      <div className="flex gap-5 overflow-hidden pb-4">
        {['a', 'b', 'c', 'd', 'e'].map((key) => (
          <Skeleton key={key} className="aspect-video w-[260px] flex-none rounded-[8px] bg-glass sm:w-[300px]" />
        ))}
      </div>
    </section>
  )
}

function seasonName(season: MediaSeasonSummary, t: (key: string, options?: Record<string, unknown>) => string) {
  if (season.seasonNumber === 0) return t('specialSeason')
  return season.title || t('seasonNumber', { number: season.seasonNumber })
}

function seasonSummaryLabel(
  summary: ReturnType<typeof seasonSummary>,
  t: (key: string, options?: Record<string, unknown>) => string,
) {
  switch (summary.kind) {
    case 'notAired':
      return t('seriesNotAired')
    case 'all':
      return t('seriesSeasonAllHeld', { episodes: t('episodesCount', { count: summary.total }) })
    case 'some':
      return t('seriesSeasonSomeHeld', { episodes: t('episodesCount', { count: summary.total }), held: summary.held })
    default:
      return summary.total ? t('episodesCount', { count: summary.total }) : ''
  }
}

function SeasonEpisodes({
  media,
  season,
  availability,
  today,
  picker,
}: {
  media: MediaDetails
  season: MediaSeasonSummary
  availability: TitleAvailability | undefined
  today: string
  picker: ReactNode
}) {
  const { i18n, t } = useTranslation()
  const header = (action?: ReactNode, aside?: ReactNode) => (
    <div className="mb-4 flex items-center justify-between gap-4">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        {picker}
        {action}
      </div>
      {aside}
    </div>
  )
  const details = useSeasonDetails(media.id, season.seasonNumber, getTmdbLanguage(i18n.language))
  const seasonAvailability = useSeasonAvailability(media.id, season.seasonNumber)
  const playback = useSeriesPlayback(media.id)
  const mediaKey = buildTmdbMediaKey('tv', media.id)
  const follow = useSubscriptionOf(mediaKey)

  if (!hasAired(season.airDate, today) && !seasonAvailability.data?.episodes.length) {
    return (
      <>
        {header()}
        <div className="pt-2 pb-6 text-[15px] text-ink-2 leading-[1.7]">
          <b className="mb-1.5 block text-[18px] text-ink">
            {t('seriesSeasonNotAiredTitle', { season: seasonName(season, t) })}
          </b>
          {follow ? t('seriesNotAiredFollowing') : t('seriesNotAiredFollowHint')}
          {follow === null && isAiring(media) ? (
            <div className="mt-4">
              <FollowControl subject="series" subjectKey={mediaKey} name={media.title} follow={follow} look="pill" />
            </div>
          ) : null}
        </div>
      </>
    )
  }

  if (details.isLoading) {
    return (
      <>
        {header()}
        <div className="flex gap-5 overflow-hidden pb-4">
          {['a', 'b', 'c', 'd', 'e'].map((key) => (
            <Skeleton key={key} className="aspect-video w-[260px] flex-none rounded-[8px] bg-glass sm:w-[300px]" />
          ))}
        </div>
      </>
    )
  }

  const episodes = details.data?.episodes ?? []
  const statuses = episodes.map((episode) =>
    episodeStatus(
      episode,
      seasonAvailability.data ?? undefined,
      today,
      episodePlayback(playback.data?.episodes, season.seasonNumber, episode.episodeNumber),
    ),
  )
  const currentIndex = currentEpisodeIndex(statuses)
  const partlyHeld = statuses.some(isHeld)
  const missing = partlyHeld ? statuses.filter(isMissing).length : 0
  const held = statuses.filter(isHeld).length
  return (
    <>
      {header(
        <SeasonAction
          media={media}
          season={season}
          availability={availability}
          seasonAvailability={seasonAvailability.data ?? undefined}
          missing={missing}
        />,
        episodes.length ? (
          <span className="shrink-0 text-[14px] text-ink-3 tabular-nums">
            {t('seriesSeasonHeldOf', { held, total: episodes.length })}
          </span>
        ) : null,
      )}
      <ScrollRow as="ul" label={seasonName(season, t)} className="gap-5">
        {episodes.map((episode, index) => (
          <EpisodeCard
            key={episode.episodeNumber}
            seriesId={media.id}
            seasonNumber={season.seasonNumber}
            episode={episode}
            status={statuses[index] as EpisodeStatus}
            current={index === currentIndex}
            markMissing={partlyHeld}
          />
        ))}
      </ScrollRow>
      {episodes.length === 0 ? <p className="py-12 text-[15px] text-ink-2">{t('seasonNotFound')}</p> : null}
    </>
  )
}

function SeasonAction({
  media,
  season,
  availability,
  seasonAvailability,
  missing,
}: {
  media: MediaDetails
  season: MediaSeasonSummary
  availability: TitleAvailability | undefined
  seasonAvailability: SeasonAvailability | undefined
  missing: number
}) {
  const { t } = useTranslation()
  const { requestItem, refusalFor, pending } = useRequestComposer()
  if (!availability || !seasonAvailability) return null
  if (openSeasonRequest(availability, season.seasonNumber)) return null
  if (seasonAvailability.state !== 'none' && missing === 0) return null
  const mediaKey = buildTmdbMediaKey('tv', media.id)
  return (
    <div className="flex flex-col items-start gap-2">
      <button
        type="button"
        aria-label={t('seriesGetSeason', { season: seasonName(season, t) })}
        disabled={pending}
        onClick={() =>
          requestItem({ mediaKey, kind: 'tv', title: media.title, seasonNumber: season.seasonNumber }, { inline: true })
        }
        className="inline-flex h-8 items-center gap-1.5 rounded-full bg-glass px-3 font-semibold text-[13px] text-ink-2 transition-colors hover:bg-glass-hover hover:text-ink disabled:opacity-60"
      >
        <Plus className="size-3.5" strokeWidth={2.4} aria-hidden="true" />
        {t('titleGet')}
      </button>
      <RequestRefusal message={refusalFor({ mediaKey, seasonNumber: season.seasonNumber })} />
    </div>
  )
}

function isHeld(status: EpisodeStatus): boolean {
  return (
    status.kind === 'play' ||
    status.kind === 'playExternal' ||
    status.kind === 'resume' ||
    (status.kind === 'watched' && status.version !== null)
  )
}

function isMissing(status: EpisodeStatus): boolean {
  return status.kind === 'none' || (status.kind === 'watched' && status.version === null)
}

function currentEpisodeIndex(statuses: EpisodeStatus[]): number {
  const resume = statuses.findIndex((status) => status.kind === 'resume')
  if (resume >= 0) return resume
  const lastWatched = statuses.map((status) => status.kind).lastIndexOf('watched')
  return lastWatched >= 0 && lastWatched + 1 < statuses.length ? lastWatched + 1 : -1
}

type Translate = (key: string, options?: Record<string, unknown>) => string

function episodeBadge(
  status: EpisodeStatus,
  markMissing: boolean,
  t: Translate,
): { icon: LucideIcon; text: string; active: boolean } | null {
  switch (status.kind) {
    case 'playNow': {
      const share = percent(status.progress)
      const text = t('seriesEpisodePlayWhileDownloading')
      return { icon: Download, text: share ? `${text} · ${share}` : text, active: true }
    }
    case 'downloading': {
      const share = percent(status.progress)
      const text = t('seriesEpisodeDownloading')
      return { icon: Download, text: share ? `${text} · ${share}` : text, active: true }
    }
    case 'queued':
      return { icon: Clock3, text: t('seriesEpisodeQueued'), active: false }
    case 'awaitingApproval':
      return { icon: Hourglass, text: t('titleAwaitingApproval'), active: false }
    case 'notAired':
      return {
        icon: CalendarClock,
        text: status.airDate ? t('seriesAirsOn', { date: status.airDate }) : t('seriesNotAired'),
        active: false,
      }
    case 'none':
      return markMissing ? { icon: CircleDashed, text: t('seriesEpisodeMissing'), active: false } : null
    default:
      return null
  }
}

function timeLeftLabel(status: EpisodeStatus, t: Translate): string | null {
  if (status.kind !== 'resume' || !status.durationSeconds) return null
  const left = timeLeft(status.positionSeconds, status.durationSeconds)
  if (!left) return null
  return t('seriesEpisodeLeft', { left: left.hours ? t('timeHoursMinutes', left) : t('seriesMinutesShort', left) })
}

function stillProgress(status: EpisodeStatus): { share: number; tone: 'watch' | 'download' } | null {
  if (status.kind === 'resume' && status.durationSeconds) {
    return { share: Math.min(1, status.positionSeconds / status.durationSeconds), tone: 'watch' }
  }
  if ((status.kind === 'downloading' || status.kind === 'playNow') && status.progress !== null) {
    return { share: status.progress, tone: 'download' }
  }
  return null
}

function EpisodeCard({
  seriesId,
  seasonNumber,
  episode,
  status,
  current,
  markMissing,
}: {
  seriesId: number
  seasonNumber: number
  episode: MediaEpisode
  status: EpisodeStatus
  current: boolean
  markMissing: boolean
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLLIElement>(null)
  useEffect(() => {
    const item = ref.current
    const row = item?.parentElement
    if (!current || !item || !row) return
    if (item.offsetLeft + item.offsetWidth <= row.scrollLeft + row.clientWidth) return
    row.scrollLeft = item.offsetLeft - Number.parseFloat(getComputedStyle(row).paddingLeft)
  }, [current])
  const href = episodeHref(seriesId, seasonNumber, episode.episodeNumber, status)
  const name = t('seriesEpisodeLabel', { episode: episode.episodeNumber, title: episode.title })
  const badge = episodeBadge(status, markMissing, t)
  const left = timeLeftLabel(status, t)
  const progress = stillProgress(status)
  const watched = status.kind === 'watched'
  const length = status.kind === 'notAired' ? null : episode.runtime ? formatRuntime(episode.runtime, t) : null
  const BadgeIcon = badge?.icon

  const still = (
    <div data-theme="dark" className="relative aspect-video overflow-hidden rounded-[8px] bg-ground-raise">
      {episode.stillUrl ? (
        <img
          src={episode.stillUrl}
          alt=""
          loading="lazy"
          className="size-full object-cover transition-transform duration-300 group-hover/episode:scale-[1.03]"
        />
      ) : (
        <span
          className="grid size-full place-items-center font-bold text-[40px] text-ink-3 tabular-nums"
          aria-hidden="true"
        >
          {episode.episodeNumber}
        </span>
      )}
      {badge && BadgeIcon ? (
        <span
          className={cn(
            'absolute top-2 left-2 inline-flex max-w-[calc(100%-16px)] items-center gap-1.5 rounded-md bg-shade/70 px-2 py-1 font-semibold text-[12px] backdrop-blur-sm tabular-nums',
            badge.active ? 'text-in-flight' : 'text-ink',
          )}
        >
          <BadgeIcon className="size-3.5 shrink-0" strokeWidth={2.2} aria-hidden="true" />
          <span className="truncate">{badge.text}</span>
        </span>
      ) : null}
      {watched ? (
        <span className="absolute top-2 right-2 grid size-6 place-items-center rounded-full bg-shade/70 text-ink backdrop-blur-sm">
          <Check className="size-3.5" strokeWidth={3} aria-hidden="true" />
          <span className="sr-only">{t('seriesEpisodeWatched')}</span>
        </span>
      ) : null}
      {href || progress ? (
        <>
          <span
            className="absolute inset-x-0 bottom-0 h-1/2 bg-[linear-gradient(0deg,color-mix(in_srgb,var(--shade)_70%,transparent),transparent)]"
            aria-hidden="true"
          />
          <span className="absolute inset-x-3 bottom-3 flex items-center gap-2.5" aria-hidden="true">
            {href ? (
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-ink text-ground shadow-[0_2px_10px_color-mix(in_srgb,var(--shade)_40%,transparent)] transition-transform group-hover/episode:scale-110">
                <Play className="ml-0.5 size-4 fill-current" />
              </span>
            ) : null}
            {progress ? (
              <span className="h-1 flex-1 overflow-hidden rounded-full bg-ink/30">
                <i
                  className={cn('block h-full rounded-full', progress.tone === 'watch' ? 'bg-ink' : 'bg-in-flight')}
                  style={{ width: `${Math.max(4, Math.round(progress.share * 100))}%` }}
                />
              </span>
            ) : null}
          </span>
        </>
      ) : null}
    </div>
  )

  const text = (
    <>
      <p className="mt-3 truncate text-[12px] text-ink-3 tabular-nums">
        {[t('seriesEpisodeNumber', { number: episode.episodeNumber }), length].filter(Boolean).join(' · ')}
        {left ? (
          <>
            {' · '}
            <span className="font-semibold text-ink-2">{left}</span>
          </>
        ) : null}
      </p>
      <h3 className="mt-0.5 truncate font-semibold text-[15px] text-ink">{episode.title}</h3>
      {episode.overview ? (
        <p className="mt-1 line-clamp-2 text-[13px] text-ink-2 leading-[1.55]">{episode.overview}</p>
      ) : null}
    </>
  )

  return (
    <li ref={ref} aria-label={name} className="w-[260px] flex-none snap-start sm:w-[300px]">
      {href ? (
        <Link
          to={href}
          aria-label={t('seriesPlayEpisodeLabel', { title: name })}
          className="group/episode block rounded-[10px] focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-4"
        >
          {still}
          {text}
        </Link>
      ) : (
        <div>
          {still}
          {text}
        </div>
      )}
    </li>
  )
}

function SeriesRows({ media }: { media: MediaDetails }) {
  const { t } = useTranslation()
  const related = media.recommendations.length ? media.recommendations : media.similar
  return (
    <>
      {media.cast.length ? (
        <Rail title={t('cast')}>
          {media.cast.map((person) => (
            <Link
              key={`${person.id}-${person.role}`}
              to={`/people/${person.id}`}
              className="group/person w-[132px] flex-none snap-start"
            >
              <div className="h-[176px] w-[132px] overflow-hidden rounded-[10px] bg-ground-raise">
                {person.portraitUrl ? (
                  <img src={person.portraitUrl} alt="" loading="lazy" className="size-full object-cover" />
                ) : null}
              </div>
              <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{person.name}</b>
              <span className="mt-0.5 block truncate text-[13px] text-ink-3">{person.role}</span>
            </Link>
          ))}
        </Rail>
      ) : null}
      {related.length ? (
        <Rail title={t('recommendations')}>
          {related.map((item) => (
            <Poster key={item.id} item={item} />
          ))}
        </Rail>
      ) : null}
    </>
  )
}

function episodeHref(seriesId: number, seasonNumber: number, episodeNumber: number, status: EpisodeStatus) {
  switch (status.kind) {
    case 'playNow':
      return watchEpisodePath(seriesId, seasonNumber, episodeNumber)
    case 'play':
    case 'playExternal':
    case 'resume':
      return watchEpisodePath(seriesId, seasonNumber, episodeNumber, status.version.id)
    case 'watched':
      return status.version ? watchEpisodePath(seriesId, seasonNumber, episodeNumber, status.version.id) : null
    default:
      return null
  }
}
