import { parseTmdbMediaKey } from '@shared/media-key'
import type { LibraryMediaItem } from '@shared/types/shelf'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { getTmdbLanguage } from '@/app/i18n'
import { useLibrary } from '@/app/providers/library'
import { FollowedGrid } from '@/features/follows/followed-grid'
import {
  EmptyList,
  FilmsHeader,
  FilterBar,
  FilterMenu,
  FilterToggle,
  filmsTabPaths,
  GridPoster,
  PosterGrid,
  PosterGridSkeleton,
  Segments,
} from '@/features/title/films-chrome'
import { listLibrary } from '@/shared/api'
import { useSubscriptions } from '@/shared/lib/hooks/use-subscription-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { Button } from '@/shared/ui/button'

type SavedMark = 'want' | 'seen' | 'following'
type SavedSort = 'recent' | 'oldest'

export function FilmsSavedPage() {
  const { i18n, t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const { items: states } = useLibrary()
  const asked = params.get('m')
  const mark: SavedMark = asked === 'seen' || asked === 'following' ? asked : 'want'
  const follows = useSubscriptions('series', mark === 'following')
  const sort: SavedSort = params.get('sort') === 'oldest' ? 'oldest' : 'recent'
  const onlyInLibrary = params.get('in') === '1'

  const films = states.filter((item) => (item.kind === 'movie' || item.kind === 'tv') && item.id !== null)
  const want = films.filter((item) => item.savedAt && !item.watchedAt)
  const seen = films.filter((item) => item.watchedAt)
  const marked = mark === 'want' ? want : seen
  const orderBy =
    mark === 'want'
      ? sort === 'oldest'
        ? 'savedAt asc'
        : 'savedAt desc'
      : sort === 'oldest'
        ? 'watchedAt asc'
        : 'watchedAt desc'
  const input = {
    pageSize: 100,
    status: mark === 'want' ? ('saved' as const) : ('watched' as const),
    orderBy,
    onlyInLibrary,
    language: getTmdbLanguage(i18n.language),
  } as const
  const list = useInfiniteQuery({
    queryKey: queryKeys.library.infinite(input),
    initialPageParam: 1,
    queryFn: ({ pageParam }) => listLibrary({ ...input, page: pageParam }),
    enabled: mark !== 'following',
    getNextPageParam: (page) => (page.page < page.totalPages ? page.page + 1 : undefined),
  })
  const visible = (list.data?.pages.flatMap((page) => page.items) ?? []).filter(
    (item): item is Extract<LibraryMediaItem, { id: number }> => item.kind === 'movie' || item.kind === 'tv',
  )

  function update(key: string, value: string | null) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )
  }

  const pending = list.isPending

  return (
    <>
      <FilmsHeader tab="saved" />
      <FilterBar>
        <Segments
          label={t('filmsSavedMark')}
          value={mark}
          options={[
            { value: 'want', label: t('saveMarkWant'), count: want.length },
            { value: 'seen', label: t('saveMarkWatched'), count: seen.length },
            { value: 'following', label: t('filmsSavedFollowing'), count: follows.data?.totalItems },
          ]}
          onChange={(value) => update('m', value === 'want' ? null : value)}
        />
        {mark === 'following' ? null : (
          <>
            <FilterToggle
              label={t('filmsOnlyInLibrary')}
              pressed={onlyInLibrary}
              onChange={(pressed) => update('in', pressed ? '1' : null)}
            />
            <FilterMenu
              label={t('sort')}
              value={sort}
              options={[
                {
                  value: 'recent',
                  label: mark === 'want' ? t('filmsSortRecentlySaved') : t('filmsSortRecentlyWatched'),
                },
                { value: 'oldest', label: mark === 'want' ? t('filmsSortFirstSaved') : t('filmsSortFirstWatched') },
              ]}
              onChange={(value) => update('sort', value === 'recent' ? null : value)}
            />
          </>
        )}
      </FilterBar>
      {mark === 'following' ? (
        <FollowedGrid
          subject="series"
          query={follows}
          label={t('filmsSavedFollowing')}
          pathOf={(follow) => `/series/${parseTmdbMediaKey(follow.subjectKey)?.tmdbId ?? ''}`}
          empty={t('followedEmpty_series')}
        />
      ) : (
        <>
          {pending ? <PosterGridSkeleton /> : null}
          {list.isError ? <EmptyList>{t('filmsLibraryFailed')}</EmptyList> : null}
          {!pending && !list.isError && visible.length === 0 ? (
            <EmptyList
              action={
                <Link to={filmsTabPaths.discover} className="font-semibold text-[14px] text-ink underline">
                  {t('filmsSavedEmptyAction')}
                </Link>
              }
            >
              {onlyInLibrary && marked.length > 0
                ? t('filmsSavedNoneInLibrary')
                : mark === 'want'
                  ? t('filmsSavedEmptyWant')
                  : t('filmsSavedEmptySeen')}
            </EmptyList>
          ) : null}
          {!pending && visible.length > 0 ? (
            <PosterGrid label={mark === 'want' ? t('saveMarkWant') : t('saveMarkWatched')}>
              {visible.map((item) => (
                <GridPoster
                  key={item.mediaKey}
                  item={item}
                  sub={item.held === false ? t('searchNotInLibrary') : undefined}
                />
              ))}
            </PosterGrid>
          ) : null}
          {list.hasNextPage ? (
            <div className="mt-6 flex justify-center">
              <Button variant="secondary" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                {t('loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </>
  )
}
