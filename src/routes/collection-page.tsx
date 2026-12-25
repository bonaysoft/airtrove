import { buildTmdbMediaKey } from '@shared/media-key'
import type { CollectionDetails, CollectionPart } from '@shared/types/shelf'
import type { TitleAvailability } from '@shared/types/views'
import { Download, LoaderCircle, Play, Star } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { collectionDisplayName } from '@/features/collections/collection-card'
import { RequestRefusal, useRequestComposer } from '@/features/requests/request-composer'
import { quotaRefusal } from '@/features/requests/request-status'
import { titlePath } from '@/features/title/poster'
import { brandClassName, primaryClassName, StageSkeleton, stageImage, TopBar, watchPath } from '@/routes/title-page'
import { ApiError } from '@/shared/api'
import { useTitlesAvailability } from '@/shared/lib/hooks/use-availability-queries'
import { useCollection } from '@/shared/lib/hooks/use-collection-queries'
import { useCreateRequest } from '@/shared/lib/hooks/use-request-queries'
import { percent, titleAction } from '@/shared/lib/title-action'
import { cn } from '@/shared/lib/utils'

export function TmdbCollectionPage() {
  const { tmdbId } = useParams()
  const id = Number(tmdbId)
  return <CollectionView collectionKey={{ tmdbId: Number.isInteger(id) && id > 0 ? id : 0 }} />
}

export function CollectionPage() {
  const { id = '' } = useParams()
  return <CollectionView collectionKey={{ id }} />
}

function CollectionView({ collectionKey }: { collectionKey: { id: string } | { tmdbId: number } }) {
  const { i18n, t } = useTranslation()
  const collection = useCollection(collectionKey, getTmdbLanguage(i18n.language))
  const parts = collection.data?.parts ?? []
  const availability = useTitlesAvailability(parts.map(partKey))

  if (collection.isPending) return <StageSkeleton />
  if (!collection.data) {
    return (
      <div className="relative grid min-h-[60vh] place-items-center px-4 pt-[calc(4rem+var(--safe-top))] text-ink-2">
        <TopBar />
        {collection.error instanceof ApiError && collection.error.status === 404
          ? t('collectionNotFound')
          : t('collectionFailed')}
      </div>
    )
  }

  const statuses = parts.map((part) => partStatus(part, availability.data?.get(partKey(part))))
  return (
    <div className="pb-16">
      <CollectionStage collection={collection.data} statuses={statuses} availability={availability.data} />
      <section aria-label={t('collectionPartsLabel')} className="px-4 pt-4 sm:px-[56px]">
        <ol className="flex flex-col">
          {parts.map((part, index) => (
            <PartRow
              key={part.media.id}
              part={part}
              index={index}
              status={statuses[index] as PartStatus}
              availability={availability.data?.get(partKey(part))}
            />
          ))}
        </ol>
      </section>
    </div>
  )
}

type PartStatus = 'library' | 'downloading' | 'requested' | 'missing' | 'unreleased'

function partStatus(part: CollectionPart, availability: TitleAvailability | undefined): PartStatus {
  if (part.state === 'library' || availability?.state === 'available') return 'library'
  if (availability?.state === 'downloading') return 'downloading'
  if (availability?.state === 'requested') return 'requested'
  return part.state
}

function partKey(part: CollectionPart): string {
  return buildTmdbMediaKey(part.media.kind, part.media.id)
}

function playHref(part: CollectionPart, availability: TitleAvailability | undefined): string {
  const action = titleAction(availability)
  return part.media.kind === 'movie' && action.kind === 'play'
    ? watchPath(part.media.id, action.version.id)
    : titlePath(part.media)
}

function CollectionStage({
  collection,
  statuses,
  availability,
}: {
  collection: CollectionDetails
  statuses: PartStatus[]
  availability: Map<string, TitleAvailability> | undefined
}) {
  const { t } = useTranslation()
  const getMissing = useGetMissing()
  const { parts } = collection
  const inLibrary = statuses.filter((status) => status === 'library').length
  const missing = parts.filter((_, index) => statuses[index] === 'missing')
  const firstPlayable = statuses.indexOf('library')
  const years = parts.flatMap((part) => (part.media.releaseYear ? [part.media.releaseYear] : []))
  const backdrop = collection.backdropUrl ?? parts.find((part) => part.media.backdropUrl)?.media.backdropUrl ?? null
  const first = parts[firstPlayable]
  const name = collectionDisplayName({ id: collection.id ?? '', name: collection.name }, t)

  return (
    <section
      aria-label={name}
      data-theme="dark"
      className="relative isolate flex min-h-[64vh] items-end overflow-x-clip bg-ground px-4 pt-[calc(5rem+var(--safe-top))] pb-8 sm:min-h-[72vh] sm:px-[56px] sm:pb-12"
    >
      {backdrop ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-20 bg-center bg-cover bg-no-repeat"
          style={{ backgroundImage: `url(${stageImage(backdrop)})` }}
        />
      ) : null}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),var(--ground)_30%,color-mix(in_srgb,var(--ground)_82%,transparent)_55%,color-mix(in_srgb,var(--ground)_15%,transparent)_85%)] sm:bg-[linear-gradient(90deg,color-mix(in_srgb,var(--ground)_92%,transparent),color-mix(in_srgb,var(--ground)_60%,transparent)_38%,transparent_70%),linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_55%,transparent)_26%,transparent_55%)]"
      />
      <TopBar />
      <div className="w-full max-w-[680px]">
        <h1 className="font-bold text-[40px] text-ink leading-[1.05] tracking-[-0.02em] sm:text-[52px]">{name}</h1>
        <div className="mt-3.5 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 font-medium text-[15px] text-ink-2 tabular-nums">
          <span>
            {collection.source === 'tmdb'
              ? t('collectionMetaSeries', { count: parts.length })
              : t('collectionMetaCollection', { count: parts.length })}
          </span>
          {collection.source === 'tmdb' ? <span>{t('collectionInLibrary', { count: inLibrary })}</span> : null}
          {years.length > 1 && years[0] !== years.at(-1) ? (
            <span>{t('collectionYears', { from: years[0], to: years.at(-1) })}</span>
          ) : null}
        </div>
        <div className="mt-[26px] flex items-center gap-3">
          {first ? (
            <Link
              to={playHref(first, availability?.get(partKey(first)))}
              className={cn(primaryClassName, brandClassName)}
            >
              <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
              {firstPlayable > 0 ? t('collectionPlayPart', { number: firstPlayable + 1 }) : t('play')}
            </Link>
          ) : null}
          {missing.length > 0 ? (
            <button
              type="button"
              disabled={getMissing.pending}
              onClick={() => getMissing.run(missing)}
              className="inline-flex h-[52px] items-center gap-[9px] rounded-xl bg-glass-hover px-[22px] font-bold text-[16px] text-ink whitespace-nowrap backdrop-blur-xl transition-colors hover:bg-glass disabled:opacity-60 max-sm:flex-1 max-sm:justify-center max-sm:px-3.5"
            >
              {getMissing.pending ? (
                <LoaderCircle className="size-[18px] animate-spin" aria-hidden="true" />
              ) : (
                <Download className="size-[18px]" aria-hidden="true" />
              )}
              {t('collectionGetMissing', { count: missing.length })}
            </button>
          ) : null}
        </div>
        <RequestRefusal message={getMissing.refusal} className="mt-3" />
        {collection.overview ? (
          <p className="mt-[22px] line-clamp-3 max-w-[62ch] text-[16px] text-ink-2 leading-[1.65]">
            {collection.overview}
          </p>
        ) : null}
      </div>
    </section>
  )
}

function useGetMissing() {
  const { t, i18n } = useTranslation()
  const create = useCreateRequest()
  const [pending, setPending] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)

  async function run(parts: CollectionPart[]) {
    setPending(true)
    setRefusal(null)
    let requested = 0
    try {
      for (const part of parts) {
        try {
          await create.mutateAsync({ mediaKey: partKey(part) })
          requested += 1
        } catch (error) {
          const quota = quotaRefusal(error, t, i18n.language)
          if (quota) {
            setRefusal(quota)
            break
          }
          if (!(error instanceof ApiError && error.status === 409)) {
            toast.error(error instanceof Error ? error.message : t('requestSubmitFailed'))
            break
          }
        }
      }
    } finally {
      setPending(false)
    }
    if (requested > 0) toast.success(t('collectionGetMissingDone', { count: requested }))
  }

  return { run, pending, refusal }
}

function PartRow({
  part,
  index,
  status,
  availability,
}: {
  part: CollectionPart
  index: number
  status: PartStatus
  availability: TitleAvailability | undefined
}) {
  const { t } = useTranslation()
  const { requestItem, refusalFor, pending } = useRequestComposer()
  const target = { mediaKey: partKey(part), kind: part.media.kind, title: part.media.title }
  const year = part.releaseDate?.slice(0, 4) ?? part.media.releaseYear
  const getButton = (
    <button
      type="button"
      disabled={pending}
      onClick={() => requestItem(target, { inline: true })}
      className={cn(rowButtonClassName, 'bg-glass-hover text-ink hover:bg-glass')}
    >
      <Download className="size-3.5" aria-hidden="true" />
      {t('titleGet')}
    </button>
  )

  let action: ReactNode
  switch (status) {
    case 'library':
      action = (
        <Link to={playHref(part, availability)} className={cn(rowButtonClassName, 'bg-brand text-brand-ink')}>
          <Play className="size-3.5 fill-current" aria-hidden="true" />
          {t('play')}
        </Link>
      )
      break
    case 'downloading': {
      const share = percent(availability?.downloads[0]?.progress ?? null)
      action = <span>{share ? `${t('titleArriving')} · ${share}` : t('titleArriving')}</span>
      break
    }
    case 'requested':
      action =
        part.state === 'unreleased' && year ? (
          <span>{t('collectionReleasesRequested', { year })}</span>
        ) : (
          <span>
            {availability?.requests[0]?.status === 'approved' ? t('titleAwaitingRelease') : t('titleAwaitingApproval')}
          </span>
        )
      break
    case 'unreleased':
      action = (
        <>
          {year ? <span>{t('collectionReleases', { year })}</span> : null}
          {getButton}
        </>
      )
      break
    default:
      action = getButton
  }

  return (
    <li
      className={cn(
        'grid grid-cols-[22px_56px_1fr] items-center gap-x-3.5 gap-y-2 border-line border-b py-3.5 sm:grid-cols-[28px_72px_1fr_auto] sm:gap-x-5',
        status === 'unreleased' && '[&_img]:opacity-50',
      )}
    >
      <span className="text-center font-bold text-[18px] text-ink-3 tabular-nums">{index + 1}</span>
      <Link to={titlePath(part.media)} state={{ media: part.media }} className="block">
        <span className="block aspect-[2/3] overflow-hidden rounded-[7px] bg-ground-raise">
          {part.media.posterUrl ? (
            <img src={part.media.posterUrl} alt="" loading="lazy" className="size-full object-cover" />
          ) : null}
        </span>
      </Link>
      <div className="min-w-0">
        <h3 className="font-bold text-[16px] text-ink">
          <Link to={titlePath(part.media)} state={{ media: part.media }} className="hover:underline">
            {part.media.title}
          </Link>
          {year ? <span className="ml-2 font-medium text-[14px] text-ink-3 tabular-nums">{year}</span> : null}
        </h3>
        {part.media.overview ? (
          <p className="mt-1.5 line-clamp-2 max-w-[72ch] text-[14px] text-ink-2 leading-[1.6] max-sm:hidden">
            {part.media.overview}
          </p>
        ) : null}
        <RequestRefusal message={refusalFor(target)} className="mt-1.5" />
      </div>
      <div className="col-start-3 flex flex-wrap items-center gap-2.5 text-[13px] text-ink-3 sm:col-start-4 sm:justify-end">
        {part.media.rating ? (
          <span className="mr-2 inline-flex items-center gap-1 text-ink-2 tabular-nums">
            <Star className="size-[13px] fill-in-flight text-in-flight" aria-hidden="true" />
            {part.media.rating.toFixed(1)}
          </span>
        ) : null}
        {action}
      </div>
    </li>
  )
}

const rowButtonClassName =
  'inline-flex h-[34px] items-center gap-[7px] whitespace-nowrap rounded-[9px] px-3.5 font-bold text-[13px] transition-colors disabled:opacity-60'
