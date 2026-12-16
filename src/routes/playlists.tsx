import { PLAYLIST_KINDS, type PlaylistOrder, type PlaylistSummary } from '@shared/types/shelf'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { AdminBar } from '@/components/admin/admin-ui'
import { NewPlaylistDialog, PlaylistCountLine, PlaylistThumb } from '@/components/collections/playlist-dialogs'
import { LoadMore } from '@/components/load-more'
import { EmptyList, FilterBar, FilterMenu, Segments } from '@/components/title/films-chrome'
import { Skeleton } from '@/components/ui/skeleton'
import { usePlaylists } from '@/hooks/use-collection-queries'

const FILTERS = PLAYLIST_KINDS
const SORTS = ['updated', 'name'] as const
const ORDER_BY: Record<(typeof SORTS)[number], PlaylistOrder> = { updated: 'updatedAt desc', name: 'name asc' }

export function PlaylistsPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const filter = pick(params.get('kind'), FILTERS, 'all')
  const sort = pick(params.get('sort'), SORTS, 'updated')
  const playlists = usePlaylists({ kind: filter, orderBy: ORDER_BY[sort] })
  const [creating, setCreating] = useState(false)
  const items = playlists.data?.items ?? []

  function update(key: string, value: string, fallback: string) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value !== fallback) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )
  }

  return (
    <>
      <AdminBar title={t('playlistsTitle')} />
      <FilterBar>
        <Segments
          label={t('type')}
          value={filter}
          options={FILTERS.map((value) => ({
            value,
            label: t(value === 'all' ? 'playlistsAll' : value === 'video' ? 'playlistsVideo' : 'playlistsMusic'),
            count: playlists.data && value === filter ? playlists.data.totalItems : undefined,
          }))}
          onChange={(value) => update('kind', value, 'all')}
        />
        <FilterMenu
          label={t('sort')}
          value={sort}
          options={[
            { value: 'updated', label: t('playlistsSortUpdated') },
            { value: 'name', label: t('playlistsSortName') },
          ]}
          onChange={(value) => update('sort', value, 'updated')}
        />
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="ml-auto inline-flex h-[38px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] bg-brand px-3.5 font-semibold text-[14px] text-brand-ink transition-opacity hover:opacity-90"
        >
          <Plus className="size-4" aria-hidden="true" />
          {t('playlistsNew')}
        </button>
      </FilterBar>
      {playlists.error ? <EmptyList>{t('playlistsFailed')}</EmptyList> : null}
      {!playlists.error && (playlists.isPending || items.length > 0) ? (
        <section
          aria-label={t('playlistsTitle')}
          className="grid grid-cols-1 gap-x-[18px] gap-y-7 px-4 pt-4 pb-14 min-[480px]:grid-cols-2 sm:grid-cols-[repeat(auto-fill,minmax(280px,1fr))] sm:px-[56px]"
        >
          {playlists.isPending
            ? Array.from({ length: 3 }, (_, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
                <div key={index}>
                  <Skeleton className="aspect-square w-full rounded-[10px] bg-glass" />
                  <Skeleton className="mt-2.5 h-4 w-1/2 bg-glass" />
                </div>
              ))
            : items.map((playlist) => <PlaylistCard key={playlist.id} playlist={playlist} />)}
        </section>
      ) : null}
      <LoadMore list={playlists} className="-mt-8 mb-14" />
      {!playlists.error && !playlists.isPending && items.length === 0 ? (
        <EmptyList>{t('playlistsEmpty')}</EmptyList>
      ) : null}
      <NewPlaylistDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(playlist) => navigate(`/playlists/${encodeURIComponent(playlist.id)}`)}
      />
    </>
  )
}

function PlaylistCard({ playlist }: { playlist: PlaylistSummary }) {
  return (
    <Link
      to={`/playlists/${encodeURIComponent(playlist.id)}`}
      className="group/card block min-w-0 focus-visible:outline-none"
    >
      <PlaylistThumb
        covers={playlist.covers}
        className="w-full rounded-[10px] shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)] transition-transform duration-300 ease-out-quint group-hover/card:-translate-y-1 group-focus-visible/card:outline-2 group-focus-visible/card:outline-brand"
      />
      <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{playlist.name}</b>
      <span className="mt-0.5 block truncate text-[13px] text-ink-3 tabular-nums">
        <PlaylistCountLine playlist={playlist} />
      </span>
    </Link>
  )
}

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}
