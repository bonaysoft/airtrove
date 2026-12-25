import type { MediaKind } from '@shared/types/common'
import type { MediaDiscoverInput, MediaDiscoverSort, MediaSearchItem } from '@shared/types/metadata'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { getTmdbLanguage } from '@/app/i18n'
import {
  ClearFilters,
  EmptyList,
  FilmsHeader,
  FilterBar,
  FilterMenu,
  filmsTabPaths,
  GridPoster,
  PosterGrid,
  PosterGridSkeleton,
  Segments,
} from '@/features/title/films-chrome'
import { Poster, Rail } from '@/features/title/poster'
import {
  useDiscoverMedia,
  useMediaGenres,
  usePopularMedia,
  useTrendingMedia,
} from '@/shared/lib/hooks/use-media-queries'
import { Skeleton } from '@/shared/ui/skeleton'

export const ANIMATION_GENRE_ID = 16

const DISCOVER_KINDS = ['all', 'movie', 'tv', 'anime'] as const
type DiscoverKind = (typeof DISCOVER_KINDS)[number]
const DISCOVER_SORTS = ['popular', 'rating', 'newest'] as const
type DiscoverSort = (typeof DISCOVER_SORTS)[number]

const GRID_FILTERS = ['genre', 'year', 'country', 'sort'] as const

const COUNTRIES = ['CN', 'US', 'JP', 'KR', 'GB', 'FR', 'DE', 'HK', 'TW', 'IN', 'TH'] as const
const FIRST_YEAR = 1950

export function FilmsDiscoverPage() {
  const { i18n, t } = useTranslation()
  const language = getTmdbLanguage(i18n.language)
  const [params, setParams] = useSearchParams()
  const kind = pick(params.get('kind'), DISCOVER_KINDS, 'all')
  const sort = params.get('sort') ? pick(params.get('sort'), DISCOVER_SORTS, 'popular') : ''
  const genre = Number(params.get('genre')) || undefined
  const year = /^(19|20)\d{2}$/.test(params.get('year') ?? '') ? Number(params.get('year')) : undefined
  const country = COUNTRIES.find((code) => code === params.get('country'))
  const grid = GRID_FILTERS.some((key) => params.has(key))
  const movieGenres = useMediaGenres('movie', language)
  const tvGenres = useMediaGenres('tv', language)

  function update(key: string, value: string) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value && !(key === 'kind' && value === 'all')) next.set(key, value)
        else next.delete(key)
        if (key === 'kind') next.delete('genre')
        return next
      },
      { replace: true },
    )
  }

  const genreOptions = genresFor(kind, movieGenres.data ?? [], tvGenres.data ?? [])
  const thisYear = new Date().getFullYear()
  const clearTo = kind === 'all' ? filmsTabPaths.discover : `${filmsTabPaths.discover}?kind=${kind}`

  return (
    <>
      <FilmsHeader tab="discover" />
      <FilterBar count={t('filmsFromTmdb')}>
        <Segments
          label={t('type')}
          value={kind}
          options={[
            { value: 'all', label: t('filmsKindAll') },
            { value: 'movie', label: t('filmsKindMovie') },
            { value: 'tv', label: t('filmsKindTv') },
            { value: 'anime', label: t('filmsKindAnime') },
          ]}
          onChange={(value) => update('kind', value)}
        />
        {kind === 'anime' ? null : (
          <FilterMenu
            label={t('filmsGenre')}
            anyLabel={t('all')}
            value={genre ? String(genre) : ''}
            options={genreOptions.map((item) => ({ value: String(item.id), label: item.name }))}
            onChange={(value) => update('genre', value)}
          />
        )}
        <FilterMenu
          label={t('year')}
          anyLabel={t('all')}
          value={year ? String(year) : ''}
          options={Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, index) => {
            const value = String(thisYear - index)
            return { value, label: value }
          })}
          onChange={(value) => update('year', value)}
          className="max-sm:hidden"
        />
        <FilterMenu
          label={t('filmsCountry')}
          anyLabel={t('all')}
          value={country ?? ''}
          options={COUNTRIES.map((code) => ({ value: code, label: t(`country${code}`) }))}
          onChange={(value) => update('country', value)}
          className="max-sm:hidden"
        />
        <FilterMenu
          label={t('sort')}
          anyLabel={t('filmsSortDefault')}
          value={sort}
          options={[
            { value: 'popular', label: t('sortByPopularity') },
            { value: 'rating', label: t('sortByRating') },
            { value: 'newest', label: t('sortByNewest') },
          ]}
          onChange={(value) => update('sort', value)}
        />
        {grid ? <ClearFilters to={clearTo} label={t('filmsClearFilters')} /> : null}
      </FilterBar>
      {grid ? (
        <DiscoverGrid
          kind={kind}
          language={language}
          sort={sort || 'popular'}
          genre={genre}
          year={year}
          country={country}
          movieGenreIds={(movieGenres.data ?? []).map((item) => item.id)}
          tvGenreIds={(tvGenres.data ?? []).map((item) => item.id)}
        />
      ) : (
        <DiscoverRails kind={kind} language={language} />
      )}
    </>
  )
}

function DiscoverRails({ kind, language }: { kind: DiscoverKind; language: string }) {
  const { t } = useTranslation()
  const charts = chartsFor(kind, t)
  return (
    <div className="pb-14">
      {charts.map((chart) => (
        <ChartRail key={chart.key} chart={chart} language={language} />
      ))}
    </div>
  )
}

interface Chart {
  key: string
  title: string
  more: string
  source:
    | { kind: 'trending' }
    | { kind: 'popular'; media: MediaKind }
    | { kind: 'discover'; input: Omit<MediaDiscoverInput, 'page' | 'language'> }
}

function chartsFor(kind: DiscoverKind, t: (key: string) => string): Chart[] {
  const more = (k: DiscoverKind, sort: DiscoverSort) =>
    `${filmsTabPaths.discover}?${new URLSearchParams({ ...(k === 'all' ? {} : { kind: k }), sort })}`
  const anime = { genreId: ANIMATION_GENRE_ID }
  switch (kind) {
    case 'movie':
      return [
        {
          key: 'movie-popular',
          title: t('filmsPopularMovies'),
          more: more('movie', 'popular'),
          source: { kind: 'popular', media: 'movie' },
        },
        {
          key: 'movie-rating',
          title: t('filmsTopRatedMovies'),
          more: more('movie', 'rating'),
          source: { kind: 'discover', input: { kind: 'movie', sortBy: 'vote_average.desc' } },
        },
        {
          key: 'movie-newest',
          title: t('filmsNewestMovies'),
          more: more('movie', 'newest'),
          source: { kind: 'discover', input: { kind: 'movie', sortBy: 'primary_release_date.desc' } },
        },
      ]
    case 'tv':
      return [
        {
          key: 'tv-popular',
          title: t('filmsPopularSeries'),
          more: more('tv', 'popular'),
          source: { kind: 'popular', media: 'tv' },
        },
        {
          key: 'tv-rating',
          title: t('filmsTopRatedSeries'),
          more: more('tv', 'rating'),
          source: { kind: 'discover', input: { kind: 'tv', sortBy: 'vote_average.desc' } },
        },
        {
          key: 'tv-newest',
          title: t('filmsNewestSeries'),
          more: more('tv', 'newest'),
          source: { kind: 'discover', input: { kind: 'tv', sortBy: 'first_air_date.desc' } },
        },
      ]
    case 'anime':
      return [
        {
          key: 'anime-popular',
          title: t('filmsPopularAnime'),
          more: more('anime', 'popular'),
          source: { kind: 'discover', input: { kind: 'tv', sortBy: 'popularity.desc', ...anime } },
        },
        {
          key: 'anime-rating',
          title: t('filmsTopRatedAnime'),
          more: more('anime', 'rating'),
          source: { kind: 'discover', input: { kind: 'tv', sortBy: 'vote_average.desc', ...anime } },
        },
        {
          key: 'anime-movies',
          title: t('filmsAnimatedFilms'),
          more: more('anime', 'popular'),
          source: { kind: 'discover', input: { kind: 'movie', sortBy: 'popularity.desc', ...anime } },
        },
      ]
    default:
      return [
        {
          key: 'trending',
          title: t('filmsTrendingThisWeek'),
          more: more('all', 'popular'),
          source: { kind: 'trending' },
        },
        {
          key: 'movie-popular',
          title: t('filmsPopularMovies'),
          more: more('movie', 'popular'),
          source: { kind: 'popular', media: 'movie' },
        },
        {
          key: 'tv-popular',
          title: t('filmsPopularSeries'),
          more: more('tv', 'popular'),
          source: { kind: 'popular', media: 'tv' },
        },
        {
          key: 'anime-rating',
          title: t('filmsTopRatedAnime'),
          more: more('anime', 'rating'),
          source: { kind: 'discover', input: { kind: 'tv', sortBy: 'vote_average.desc', ...anime } },
        },
      ]
  }
}

function ChartRail({ chart, language }: { chart: Chart; language: string }) {
  const { t } = useTranslation()
  const { source } = chart
  const trending = useTrendingMedia(language, { enabled: source.kind === 'trending' })
  const popular = usePopularMedia(source.kind === 'popular' ? source.media : 'movie', language, {
    enabled: source.kind === 'popular',
  })
  const discover = useDiscoverMedia(
    source.kind === 'discover' ? { ...source.input, language } : { kind: 'movie', language },
    { enabled: source.kind === 'discover' },
  )
  const query = source.kind === 'trending' ? trending : source.kind === 'popular' ? popular : discover
  const items: MediaSearchItem[] =
    source.kind === 'trending'
      ? (trending.data ?? [])
      : source.kind === 'popular'
        ? (popular.data ?? [])
        : (discover.data?.pages[0]?.results ?? [])

  if (!query.isLoading && items.length === 0) return null
  return (
    <Rail
      title={chart.title}
      action={
        <Link to={chart.more} className="font-semibold text-[14px] text-ink-2 hover:text-ink">
          {t('filmsAll')}
        </Link>
      }
    >
      {query.isLoading
        ? Array.from({ length: 8 }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
            <Skeleton key={index} className="aspect-[2/3] w-[168px] flex-none rounded-[10px] bg-glass" />
          ))
        : items.slice(0, 20).map((item) => <Poster key={`${item.kind}-${item.id}`} item={item} />)}
    </Rail>
  )
}

function DiscoverGrid({
  kind,
  language,
  sort,
  genre,
  year,
  country,
  movieGenreIds,
  tvGenreIds,
}: {
  kind: DiscoverKind
  language: string
  sort: DiscoverSort
  genre?: number
  year?: number
  country?: string
  movieGenreIds: number[]
  tvGenreIds: number[]
}) {
  const { t } = useTranslation()
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  const genreId = kind === 'anime' ? ANIMATION_GENRE_ID : genre
  const includes = (media: MediaKind) =>
    (kind === 'all' || kind === 'anime' || kind === media) &&
    (kind === 'anime' || !genre || (media === 'movie' ? movieGenreIds : tvGenreIds).includes(genre))
  const input = (media: MediaKind) => ({
    kind: media,
    language,
    sortBy: sortBy(sort, media),
    genreId,
    year,
    originCountry: country,
  })
  const movies = useDiscoverMedia(input('movie'), { enabled: includes('movie') })
  const series = useDiscoverMedia(input('tv'), { enabled: includes('tv') })
  const sources = [includes('movie') ? movies : null, includes('tv') ? series : null].filter(
    (source): source is typeof movies => source !== null,
  )
  const items = interleave(sources.map((source) => source.data?.pages.flatMap((page) => page.results) ?? []))
  const loading = sources.some((source) => source.isLoading)
  const hasMore = sources.some((source) => source.hasNextPage)
  const fetching = sources.some((source) => source.isFetchingNextPage)

  useEffect(() => {
    const target = loadMoreRef.current
    if (!target || !hasMore) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting || fetching) return
        for (const source of sources) if (source.hasNextPage) void source.fetchNextPage()
      },
      { root: target.closest('[data-page-scroller]'), rootMargin: '480px 0px' },
    )
    observer.observe(target)
    return () => observer.disconnect()
  })

  if (loading) return <PosterGridSkeleton count={18} />
  if (items.length === 0) return <EmptyList>{t('filmsDiscoverNoMatch')}</EmptyList>
  return (
    <>
      <PosterGrid label={t('filmsTabDiscover')}>
        {items.map((item) => (
          <GridPoster key={`${item.kind}-${item.id}`} item={item} />
        ))}
      </PosterGrid>
      <div ref={loadMoreRef} className="flex min-h-10 items-center justify-center pb-10 text-[13px] text-ink-3">
        {fetching ? t('loadingMore') : hasMore ? null : t('noMoreMedia')}
      </div>
    </>
  )
}

export function interleave(lists: MediaSearchItem[][]): MediaSearchItem[] {
  const seen = new Set<string>()
  const result: MediaSearchItem[] = []
  const longest = Math.max(0, ...lists.map((list) => list.length))
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      const item = list[index]
      if (!item) continue
      const key = `${item.kind}-${item.id}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(item)
    }
  }
  return result
}

function sortBy(sort: DiscoverSort, media: MediaKind): MediaDiscoverSort {
  if (sort === 'rating') return 'vote_average.desc'
  if (sort === 'newest') return media === 'movie' ? 'primary_release_date.desc' : 'first_air_date.desc'
  return 'popularity.desc'
}

function genresFor(
  kind: DiscoverKind,
  movie: Array<{ id: number; name: string }>,
  tv: Array<{ id: number; name: string }>,
): Array<{ id: number; name: string }> {
  if (kind === 'movie') return movie
  if (kind === 'tv') return tv
  const merged = new Map(movie.map((item) => [item.id, item]))
  for (const item of tv) if (!merged.has(item.id)) merged.set(item.id, item)
  return [...merged.values()]
}

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}
