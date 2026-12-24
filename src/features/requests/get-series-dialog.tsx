import { parseTmdbMediaKey } from '@shared/media-key'
import type { RequestKind } from '@shared/types/common'
import type { MediaSeasonSummary } from '@shared/types/metadata'
import type { OwnWeeklyQuota } from '@shared/types/requests'
import { Check, CircleAlert, CircleCheck, Clock3, Download } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { useTitleAvailability } from '@/shared/lib/hooks/use-availability-queries'
import { useMediaDetails } from '@/shared/lib/hooks/use-media-queries'
import { useCreateSeasonRequests, useRequestPolicy } from '@/shared/lib/hooks/use-request-queries'
import { useFollow, useSubscriptionOf } from '@/shared/lib/hooks/use-subscription-queries'
import { hasAired, isAiring, localToday, openSeasonRequest } from '@/shared/lib/series'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/shared/ui/dialog'
import { Skeleton } from '@/shared/ui/skeleton'
import { Switch } from '@/shared/ui/switch'
import { quotaRefusal, quotaUsedUp, requestFailureMessage } from './request-status'

export interface GetSeriesTarget {
  mediaKey: string
  title: string
}

export function GetSeriesDialog({ target, onClose }: { target: GetSeriesTarget | null; onClose: () => void }) {
  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="gap-0 overflow-hidden rounded-[18px] border border-line bg-ground-raise p-0 text-ink ring-0 sm:max-w-[560px]">
        {target ? <GetSeriesForm target={target} onDone={onClose} /> : null}
      </DialogContent>
    </Dialog>
  )
}

type SeasonChoice = MediaSeasonSummary & { held: 'library' | 'requested' | null }

function GetSeriesForm({ target, onDone }: { target: GetSeriesTarget; onDone: () => void }) {
  const { t, i18n } = useTranslation()
  const tmdbId = parseTmdbMediaKey(target.mediaKey)?.tmdbId ?? 0
  const details = useMediaDetails('tv', tmdbId, getTmdbLanguage(i18n.language))
  const availability = useTitleAvailability(target.mediaKey)
  const policy = useRequestPolicy()
  const create = useCreateSeasonRequests()
  const media = details.data?.id === tmdbId ? details.data : null
  const today = localToday()
  const airing = media ? isAiring(media) : false

  const seasons = useMemo<SeasonChoice[]>(() => {
    if (!media) return []
    return media.seasons
      .filter((season) => season.seasonNumber > 0 && hasAired(season.airDate, today))
      .map((season) => {
        const inLibrary = availability.data?.seasons.find((item) => item.seasonNumber === season.seasonNumber)
        const full = Boolean(inLibrary && season.episodeCount !== null && inLibrary.episodeCount >= season.episodeCount)
        const requested = openSeasonRequest(availability.data ?? undefined, season.seasonNumber)
        return { ...season, held: full ? 'library' : requested ? 'requested' : null }
      })
  }, [media, availability.data, today])
  const open = seasons.filter((season) => season.held === null)

  const [selected, setSelected] = useState<Set<number> | null>(null)
  const [follow, setFollow] = useState(true)
  const followSeries = useFollow()
  const followed = useSubscriptionOf(target.mediaKey)
  const offerFollow = airing && followed === null
  const [failure, setFailure] = useState<{ message: string; quota: boolean } | null>(null)
  const quota = policy.data?.weeklyQuotas?.tv
  const quotaUsed = quota !== undefined && quota.remaining === 0
  useEffect(() => {
    if (selected === null && media && !availability.isLoading) {
      setSelected(new Set(open.map((season) => season.seasonNumber)))
    }
  }, [selected, media, availability.isLoading, open])

  const chosen = open.filter((season) => selected?.has(season.seasonNumber))
  const episodes = chosen.reduce((sum, season) => sum + (season.episodeCount ?? 0), 0)
  const allChosen = open.length > 0 && chosen.length === open.length

  const toggle = (seasonNumber: number) =>
    setSelected((current) => {
      const next = new Set(current ?? [])
      if (next.has(seasonNumber)) next.delete(seasonNumber)
      else next.add(seasonNumber)
      return next
    })

  const submit = () => {
    setFailure(null)
    if (offerFollow && follow) followSeries.mutate({ subjectKey: target.mediaKey, mode: 'notify' })
    create.mutate(
      {
        mediaKey: target.mediaKey,
        seasons: chosen.map((season) => ({ seasonNumber: season.seasonNumber })),
      },
      {
        onSuccess: (results) => {
          const failed = results.filter((result) => result.status === 'rejected')
          const made = results.length - failed.length
          if (made > 0) toast.success(t('getSeriesDone', { title: target.title, count: made }))
          if (!failed.length) return onDone()
          const reasons = new Set(failed.map((result) => failureReason(result.reason)))
          setFailure({
            message: [...reasons].join(' '),
            quota: failed.every((result) => quotaRefusal(result.reason, t, i18n.language) !== null),
          })
        },
        onError: (error) =>
          setFailure({ message: failureReason(error), quota: quotaRefusal(error, t, i18n.language) !== null }),
      },
    )
  }

  function failureReason(error: unknown): string {
    return requestFailureMessage(error, t, i18n.language)
  }

  return (
    <>
      <header className="flex items-center gap-4 px-6 pt-[22px] pb-[18px] pr-14">
        {media?.posterUrl ? (
          <img src={media.posterUrl} alt="" className="h-[84px] w-14 shrink-0 rounded-[7px] object-cover" />
        ) : (
          <span className="h-[84px] w-14 shrink-0 rounded-[7px] bg-glass" />
        )}
        <div className="min-w-0">
          <DialogTitle className="font-bold text-[20px] text-ink">
            {t('getSeriesTitle', { title: target.title })}
          </DialogTitle>
          <DialogDescription className="mt-1 text-[13px] text-ink-3">{t('getSeriesSubtitle')}</DialogDescription>
        </div>
      </header>

      <div className="px-6 pb-2">
        <h4 className="mt-1.5 mb-2 font-semibold text-[13px] text-ink-3">{t('getSeriesWhichSeasons')}</h4>
        {details.isError ? (
          <p className="py-3 text-[14px] text-destructive">{t('requestSeasonsFailed')}</p>
        ) : !media || selected === null ? (
          <div className="grid gap-2 py-1">
            <Skeleton className="h-11 w-full bg-glass" />
            <Skeleton className="h-11 w-full bg-glass" />
          </div>
        ) : seasons.length === 0 ? (
          <p className="py-3 text-[14px] text-ink-2">{t('getSeriesNothingAired')}</p>
        ) : (
          <fieldset className="max-h-[44vh] overflow-y-auto" aria-label={t('getSeriesWhichSeasons')}>
            {open.length > 1 ? (
              <SeasonOption
                className="rounded-b-none border-line border-b"
                label={t('getSeriesAllSeasons', { count: open.length })}
                sub={t('episodesCount', { count: open.reduce((sum, season) => sum + (season.episodeCount ?? 0), 0) })}
                checked={allChosen}
                onToggle={() => setSelected(allChosen ? new Set() : new Set(open.map((season) => season.seasonNumber)))}
              />
            ) : null}
            {seasons.map((season) => (
              <SeasonOption
                key={season.seasonNumber}
                label={season.title || t('seasonNumber', { number: season.seasonNumber })}
                sub={
                  season.held === 'library'
                    ? t('getSeriesInLibrary')
                    : season.held === 'requested'
                      ? t('getSeriesRequested')
                      : [
                          season.episodeCount ? t('episodesCount', { count: season.episodeCount }) : null,
                          season.airDate?.slice(0, 4),
                        ]
                          .filter(Boolean)
                          .join(' · ')
                }
                checked={season.held === null && selected.has(season.seasonNumber)}
                disabled={season.held !== null}
                onToggle={() => toggle(season.seasonNumber)}
              />
            ))}
          </fieldset>
        )}
        {offerFollow ? (
          <div className="mt-2 flex items-center gap-3.5 rounded-xl bg-glass p-3.5">
            <span className="min-w-0 flex-1">
              <b className="block font-semibold text-[15px] text-ink">{t('followAction_series')}</b>
              <small className="mt-0.5 block text-[13px] text-ink-3">{t('getSeriesFollowHint')}</small>
            </span>
            <Switch
              checked={follow}
              onCheckedChange={setFollow}
              aria-label={t('followAction_series')}
              className="data-checked:bg-brand data-unchecked:bg-glass-hover"
            />
          </div>
        ) : null}
      </div>

      <footer className="mt-3 flex flex-wrap items-center gap-3 border-line border-t px-6 pt-[18px] pb-[22px]">
        {policy.data ? (
          <PolicyLine
            kind="tv"
            autoApprove={policy.data.autoApprove}
            quota={quota}
            chosen={chosen.length}
            quotaLeft={t('getSeriesQuotaLeft', { count: quota?.remaining ?? 0 })}
          />
        ) : null}
        <button
          type="button"
          disabled={chosen.length === 0 || create.isPending || quotaUsed}
          onClick={submit}
          className="ml-auto inline-flex h-[46px] items-center gap-2 rounded-xl bg-brand px-5 font-bold text-[16px] text-brand-ink tabular-nums transition hover:brightness-105 disabled:opacity-40"
        >
          <Download className="size-[18px]" strokeWidth={2} aria-hidden="true" />
          {chosen.length
            ? t('getSeriesSubmit', {
                seasons: t('seasonsCount', { count: chosen.length }),
                episodes: t('episodesCount', { count: episodes }),
              })
            : t('titleGet')}
        </button>
        {failure && !(failure.quota && quotaUsed) ? (
          <p role="alert" className="w-full text-right text-[13px] text-danger leading-snug">
            {failure.message}
          </p>
        ) : null}
      </footer>
    </>
  )
}

export function PolicyLine({
  kind,
  autoApprove,
  quota,
  chosen,
  quotaLeft,
}: {
  kind: RequestKind
  autoApprove: boolean
  quota: OwnWeeklyQuota | undefined
  chosen: number
  quotaLeft: string
}) {
  const { t, i18n } = useTranslation()
  if (quota && quota.remaining === 0) {
    return (
      <small className="flex min-w-0 flex-1 items-start gap-1.5 text-[13px] text-in-flight leading-snug">
        <CircleAlert className="mt-px size-[15px] shrink-0" aria-hidden="true" />
        {quotaUsedUp(kind, quota.limit, quota.retryAt, t, i18n.language)}
      </small>
    )
  }
  return (
    <small className="flex items-center gap-1.5 text-[13px] text-ink-3">
      {autoApprove ? (
        <CircleCheck className="size-[15px] text-ready" aria-hidden="true" />
      ) : (
        <Clock3 className="size-[15px] text-ink-3" aria-hidden="true" />
      )}
      {autoApprove ? t('getSeriesAutoApproved') : t('getSeriesNeedsApproval')}
      {quota ? (
        <span className={cn(chosen > quota.remaining && 'text-in-flight')}>
          {' · '}
          {quotaLeft}
        </span>
      ) : null}
    </small>
  )
}

export function SeasonOption({
  label,
  sub,
  checked,
  disabled,
  className,
  onToggle,
}: {
  label: string
  sub: string
  checked: boolean
  disabled?: boolean
  className?: string
  onToggle: () => void
}) {
  return (
    <label
      className={cn(
        'flex w-full cursor-pointer items-center gap-3.5 rounded-[11px] px-3.5 py-3 text-left transition-colors hover:bg-glass has-disabled:cursor-default has-disabled:hover:bg-transparent has-focus-visible:outline-2 has-focus-visible:outline-brand',
        className,
      )}
    >
      <input type="checkbox" className="sr-only" checked={checked} disabled={disabled} onChange={onToggle} />
      <span
        className={cn(
          'grid size-5 shrink-0 place-items-center rounded-md border-2 border-ink-3',
          checked && 'border-brand bg-brand text-brand-ink',
          disabled && 'opacity-40',
        )}
        aria-hidden="true"
      >
        <Check className={cn('size-3.5', checked ? 'opacity-100' : 'opacity-0')} strokeWidth={3} />
      </span>
      <b className={cn('min-w-0 truncate font-semibold text-[15px] text-ink', disabled && 'text-ink-3')}>{label}</b>
      <span className="ml-auto shrink-0 text-[13px] text-ink-3 tabular-nums">{sub}</span>
    </label>
  )
}
