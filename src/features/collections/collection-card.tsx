import type { CollectionSummary } from '@shared/types/shelf'
import { Layers, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { cn } from '@/shared/lib/utils'

type Translate = (key: string, options?: Record<string, unknown>) => string

export function collectionPath(collection: Pick<CollectionSummary, 'id' | 'tmdbCollectionId'>): string {
  return collection.tmdbCollectionId !== null
    ? `/collections/tmdb/${collection.tmdbCollectionId}`
    : `/collections/${encodeURIComponent(collection.id)}`
}

export function collectionDisplayName(collection: Pick<CollectionSummary, 'id' | 'name'>, t: Translate): string {
  if (collection.id === 'smart-top-rated') return t('collectionTopRated')
  if (collection.id === 'smart-recent-added') return t('collectionRecentlyAdded')
  return collection.name
}

export function CollectionCard({ collection }: { collection: CollectionSummary }) {
  const { t } = useTranslation()
  const smart = collection.source === 'smart'
  const mosaic = smart || !collection.posterUrl
  const Icon = smart ? Sparkles : Layers
  return (
    <Link to={collectionPath(collection)} className="group/card block min-w-0 focus-visible:outline-none">
      <div
        data-theme="dark"
        className="relative aspect-[2/3] overflow-hidden rounded-[10px] bg-ground-raise shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)] transition-transform duration-300 ease-out-quint group-hover/card:-translate-y-1 group-focus-visible/card:outline-2 group-focus-visible/card:outline-brand"
      >
        {mosaic ? (
          <div className="grid size-full grid-cols-2 grid-rows-2">
            {collection.posters.slice(0, 4).map((url) => (
              <img key={url} src={url} alt="" loading="lazy" className="size-full object-cover" />
            ))}
          </div>
        ) : (
          <img src={collection.posterUrl ?? ''} alt="" loading="lazy" className="size-full object-cover" />
        )}
        <span className="absolute bottom-0 left-0 inline-flex h-[26px] items-center gap-[5px] rounded-tr-[9px] bg-shade/50 px-2.5 font-bold text-[12px] text-ink backdrop-blur-md">
          <Icon className="size-3" aria-hidden="true" />
          {smart
            ? t('collectionSmart')
            : collection.source === 'tmdb'
              ? t('collectionSeriesBadge')
              : t('collectionCollectionBadge')}
        </span>
      </div>
      <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{collectionDisplayName(collection, t)}</b>
      <span className={cn('mt-0.5 block truncate text-[13px] text-ink-3 tabular-nums')}>
        {smart
          ? t('collectionSmartSub', { count: collection.itemCount })
          : t('collectionInLibrary', { count: collection.itemCount })}
      </span>
    </Link>
  )
}
