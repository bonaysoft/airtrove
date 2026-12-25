import { buildTmdbMediaKey } from '@shared/media-key'
import { ArrowLeft } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import { getTmdbLanguage } from '@/app/i18n'
import { largestFile } from '@/features/downloads/download-player-dialog'
import { type EpisodeEntry, PlayerLoading, WebPlayer } from '@/features/player/web-player'
import { episodePlay, episodeWatchPath, nextPlayableEpisode, playsOnWeb } from '@/shared/lib/episode-play'
import { useSeasonAvailability, useTitleAvailability } from '@/shared/lib/hooks/use-availability-queries'
import { useDownloadFiles } from '@/shared/lib/hooks/use-download-task-queries'
import { useLeaveBack } from '@/shared/lib/hooks/use-leave-back'
import { useMediaDetails, useSeasonDetails } from '@/shared/lib/hooks/use-media-queries'
import { useFileSubtitles, usePlayback } from '@/shared/lib/hooks/use-playback-queries'
import { nextInQueue } from '@/shared/lib/play-queue'
import { titleAction } from '@/shared/lib/title-action'

export function WatchMoviePage() {
  const { id } = useParams()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const { i18n, t } = useTranslation()
  const tmdbId = Number(id)
  const valid = Number.isInteger(tmdbId) && tmdbId > 0
  const details = useMediaDetails('movie', tmdbId, getTmdbLanguage(i18n.language))
  const availability = useTitleAvailability(valid ? buildTmdbMediaKey('movie', tmdbId) : null)
  const action = availability.data ? titleAction(availability.data, searchParams.get('file')) : null
  const downloadId = action?.kind === 'playNow' ? action.download.id : null
  const downloadFiles = useDownloadFiles(downloadId)
  const playback = usePlayback(valid && action ? { kind: 'movie', tmdbId } : null)
  const subtitles = useFileSubtitles(action?.kind === 'play' ? action.version.id : null)
  const title = details.data?.title ?? ''
  const backHref = `/movies/${tmdbId}`
  const poster = details.data?.backdropUrl ?? null
  const logo = details.data?.logoUrl ?? null
  const next = queuedNext(searchParams.get('queue'), location.pathname)

  if (action?.kind === 'play' || action?.kind === 'playNow') {
    if (playback.isPending) return <PlayerLoading title={title} poster={poster} logo={logo} backHref={backHref} />
    if (action.kind === 'play') {
      return (
        <WebPlayer
          key={action.version.links.stream}
          src={action.version.links.stream}
          fileId={action.version.id}
          title={title || action.version.fileName}
          poster={poster}
          logo={logo}
          playbackTitle={{ kind: 'movie', tmdbId }}
          playback={playback.data ?? null}
          subtitles={subtitles.data ?? []}
          subtitlesLoading={subtitles.isLoading}
          next={next}
          backHref={backHref}
        />
      )
    }
    const file = largestFile(downloadFiles.data ?? [])
    if (file) {
      return (
        <WebPlayer
          key={file.links.stream}
          src={file.links.stream}
          title={title || file.path}
          poster={poster}
          logo={logo}
          playbackTitle={{ kind: 'movie', tmdbId }}
          playback={playback.data ?? null}
          subtitles={[]}
          live={{ progress: action.progress }}
          next={next}
          backHref={backHref}
        />
      )
    }
    if (!downloadFiles.error) return <PlayerLoading title={title} poster={poster} logo={logo} backHref={backHref} />
    return (
      <Notice title={title} backHref={backHref}>
        {t('playerUnavailable')}
      </Notice>
    )
  }

  if (action?.kind === 'playExternal') {
    return (
      <Notice title={title} backHref={backHref}>
        <p>{t('watchNeedsExternalPlayer')}</p>
        <BackLink to={backHref}>{t('watchBackToTitle')}</BackLink>
      </Notice>
    )
  }

  if (!valid || (action && !availability.isLoading)) {
    return (
      <Notice title={title} backHref={backHref}>
        <p>{t('watchUnavailable')}</p>
        {valid ? <BackLink to={backHref}>{t('watchBackToTitle')}</BackLink> : null}
      </Notice>
    )
  }
  return <PlayerLoading title={title} poster={poster} logo={logo} backHref={backHref} />
}

export function WatchEpisodePage() {
  const params = useParams()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const { i18n, t } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  const tmdbId = Number(params.id)
  const seasonNumber = Number(params.season)
  const episodeNumber = Number(params.episode)
  const valid =
    Number.isInteger(tmdbId) &&
    tmdbId > 0 &&
    Number.isInteger(seasonNumber) &&
    seasonNumber >= 0 &&
    Number.isInteger(episodeNumber) &&
    episodeNumber >= 0
  const series = useMediaDetails('tv', valid ? tmdbId : 0, language)
  const seasonDetails = useSeasonDetails(valid ? tmdbId : 0, seasonNumber, language)
  const season = useSeasonAvailability(valid ? tmdbId : 0, valid ? seasonNumber : null)
  const play = episodePlay(season.data, episodeNumber, searchParams.get('file'))
  const nextInSeason = nextPlayableEpisode(season.data, episodeNumber)
  const nextSeason = useSeasonAvailability(
    valid ? tmdbId : 0,
    valid && season.data && nextInSeason === null ? seasonNumber + 1 : null,
  )
  const nextSeasonFirst = nextInSeason === null ? nextPlayableEpisode(nextSeason.data, -1) : null
  const playbackTitle = valid ? ({ kind: 'episode', tmdbId, seasonNumber, episodeNumber } as const) : null
  const playback = usePlayback(playsOnWeb(play) ? playbackTitle : null)
  const subtitles = useFileSubtitles(play.kind === 'play' ? play.version.id : null)

  const seriesTitle = series.data?.title ?? ''
  const episode = seasonDetails.data?.episodes.find((candidate) => candidate.episodeNumber === episodeNumber)
  const subtitle = [t('playerSeasonEpisode', { season: seasonNumber, episode: episodeNumber }), episode?.title]
    .filter(Boolean)
    .join(' · ')
  const backHref = `/series/${tmdbId}?s=${seasonNumber}`

  let next = queuedNext(searchParams.get('queue'), location.pathname)
  if (next === null && nextInSeason !== null) {
    const details = seasonDetails.data?.episodes.find((candidate) => candidate.episodeNumber === nextInSeason)
    next = {
      label: [t('playerEpisodeNumber', { episode: nextInSeason }), details?.title].filter(Boolean).join(' · '),
      stillUrl: details?.stillUrl ?? null,
      href: episodeWatchPath(tmdbId, seasonNumber, nextInSeason),
    }
  } else if (next === null && nextSeasonFirst !== null) {
    next = {
      label: t('playerSeasonEpisode', { season: seasonNumber + 1, episode: nextSeasonFirst }),
      stillUrl: null,
      href: episodeWatchPath(tmdbId, seasonNumber + 1, nextSeasonFirst),
    }
  }

  const episodes: EpisodeEntry[] = (seasonDetails.data?.episodes ?? []).map((candidate) => ({
    episodeNumber: candidate.episodeNumber,
    label: [t('playerEpisodeNumber', { episode: candidate.episodeNumber }), candidate.title]
      .filter(Boolean)
      .join(' · '),
    href: playsOnWeb(episodePlay(season.data, candidate.episodeNumber))
      ? episodeWatchPath(tmdbId, seasonNumber, candidate.episodeNumber)
      : null,
    current: candidate.episodeNumber === episodeNumber,
  }))

  const poster = episode?.stillUrl ?? series.data?.backdropUrl ?? null
  const logo = series.data?.logoUrl ?? null
  if (play.kind === 'play' || play.kind === 'playNow') {
    if (playback.isPending)
      return <PlayerLoading title={seriesTitle} subtitle={subtitle} poster={poster} logo={logo} backHref={backHref} />
    const src = play.kind === 'play' ? play.version.links.stream : play.stream
    return (
      <WebPlayer
        key={src}
        src={src}
        fileId={play.kind === 'play' ? play.version.id : null}
        title={seriesTitle}
        subtitle={subtitle}
        poster={poster}
        logo={logo}
        playbackTitle={playbackTitle}
        playback={playback.data ?? null}
        subtitles={play.kind === 'play' ? (subtitles.data ?? []) : []}
        subtitlesLoading={play.kind === 'play' ? subtitles.isLoading : false}
        live={play.kind === 'playNow' ? { progress: play.progress } : null}
        next={next}
        episodes={episodes}
        backHref={backHref}
      />
    )
  }
  if (play.kind === 'playExternal') {
    return (
      <Notice title={seriesTitle} backHref={backHref}>
        <p>{t('watchNeedsExternalPlayer')}</p>
        <BackLink to={backHref}>{t('watchBackToSeries')}</BackLink>
      </Notice>
    )
  }
  if (!valid || (!season.isPending && !season.isFetching)) {
    return (
      <Notice title={seriesTitle} backHref={backHref}>
        <p>{t('watchUnavailable')}</p>
        {valid ? <BackLink to={backHref}>{t('watchBackToSeries')}</BackLink> : null}
      </Notice>
    )
  }
  return <PlayerLoading title={seriesTitle} subtitle={subtitle} poster={poster} logo={logo} backHref={backHref} />
}

function queuedNext(queueId: string | null, pathname: string) {
  const queued = nextInQueue(queueId, pathname)
  return queued ? { label: queued.label, stillUrl: queued.stillUrl, href: queued.path } : null
}

function WatchShell({ title, backHref, children }: { title: string; backHref: string; children: ReactNode }) {
  const { t } = useTranslation()
  const leaveBack = useLeaveBack()
  return (
    <div
      data-theme="dark"
      className="flex min-h-dvh flex-col bg-shade pt-(--safe-top) pr-(--safe-right) pb-(--safe-bottom) pl-(--safe-left) text-ink"
    >
      <header className="flex items-center gap-3 px-4 py-4 sm:px-8">
        <Link
          to={backHref}
          replace
          onClick={leaveBack}
          aria-label={t('back')}
          className="grid size-[38px] shrink-0 place-items-center rounded-full bg-glass text-ink transition-colors hover:bg-glass-hover"
        >
          <ArrowLeft className="size-[18px]" strokeWidth={1.8} />
        </Link>
        <h1 className="truncate font-bold text-[17px]">{title}</h1>
      </header>
      <main className="flex flex-1 items-center justify-center px-0 pb-6 sm:px-8">
        <div className="w-full max-w-[min(1600px,calc((100dvh-120px)*16/9))]">{children}</div>
      </main>
    </div>
  )
}

function Notice({ title, backHref, children }: { title: string; backHref: string; children: ReactNode }) {
  return (
    <WatchShell title={title} backHref={backHref}>
      <div
        role="status"
        className="grid aspect-video w-full place-items-center rounded-lg bg-ground-raise p-6 text-center text-ink-2"
      >
        <div>{children}</div>
      </div>
    </WatchShell>
  )
}

function BackLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="mt-4 inline-block font-semibold text-ink underline">
      {children}
    </Link>
  )
}
