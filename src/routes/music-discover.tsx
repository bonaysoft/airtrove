import {
  MUSIC_CHART_COUNTRIES,
  MUSIC_CHART_GENRES,
  MUSIC_DISCOVER_RAIL_GENRES,
  SPOTIFY_CHART_COUNTRIES,
} from '@shared/music-charts'
import type { MusicChartStanding } from '@shared/types/metadata'
import type { MusicChartEntry } from '@shared/types/views'
import type { TFunction } from 'i18next'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { GenreTile } from '@/features/music/genre-tile'
import {
  AlbumCard,
  AlbumGrid,
  AlbumGridSkeleton,
  ArtistCard,
  MusicHeader,
  musicTabPaths,
} from '@/features/music/music-chrome'
import { albumSaveKey, chartItemPath } from '@/features/music/music-format'
import { ClearFilters, EmptyList, FilterBar, FilterMenu, Segments } from '@/features/title/films-chrome'
import { Rail } from '@/features/title/poster'
import { usePlayAlbum } from '@/routes/music'
import { ApiError, type MusicChartId } from '@/shared/api'
import { useMusicChart } from '@/shared/lib/hooks/use-resource-queries'
import { Button } from '@/shared/ui/button'
import { Skeleton } from '@/shared/ui/skeleton'

const DISCOVER_KINDS = ['all', 'albums', 'songs', 'artists'] as const
type DiscoverKind = (typeof DISCOVER_KINDS)[number]
type ChartKind = Exclude<DiscoverKind, 'all'>
const TOP_CHARTS: Record<ChartKind, MusicChartId> = {
  albums: 'albums-top',
  songs: 'songs-top',
  artists: 'artists-top',
}
const GENRE_KEYS = MUSIC_CHART_GENRES.map((genre) => genre.key)
const RAIL_SIZE = 20
const GRID_SIZE = 50
const CARD_WIDTH = 'w-[168px] flex-none snap-start'

const COUNTRY_CHARTS: Partial<Record<ChartKind, MusicChartId>> = {
  albums: 'albums-country',
  songs: 'songs-country',
}

const genreId = (key: string) => MUSIC_CHART_GENRES.find((genre) => genre.key === key)?.id ?? 0

const isSpotifyCountry = (code: string) =>
  SPOTIFY_CHART_COUNTRIES.includes(code as (typeof SPOTIFY_CHART_COUNTRIES)[number])

export function localChartCountry(languages: readonly string[]): string | null {
  for (const language of languages) {
    try {
      const region = new Intl.Locale(language).maximize().region?.toLowerCase()
      if (region && MUSIC_CHART_COUNTRIES.includes(region as (typeof MUSIC_CHART_COUNTRIES)[number])) return region
    } catch {}
  }
  return null
}

export function MusicDiscoverPage() {
  const { t, i18n } = useTranslation()
  const [params, setParams] = useSearchParams()
  const kind = pick(params.get('kind'), DISCOVER_KINDS, 'all')
  const gridKind: ChartKind = kind === 'all' ? 'albums' : kind
  const region = COUNTRY_CHARTS[gridKind] ? pick(params.get('region'), [...MUSIC_CHART_COUNTRIES, ''] as const, '') : ''
  const genre = region ? '' : pick(params.get('genre'), [...GENRE_KEYS, ''] as const, '')
  const chart = pick(params.get('chart'), ['top', 'new', ''] as const, '')
  const fresh = chart === 'new' && !genre && !region && (kind === 'all' || kind === 'albums')
  const grid = Boolean(genre || chart || region)
  const regionName = new Intl.DisplayNames([i18n.language], { type: 'region' })

  function update(key: 'kind' | 'genre' | 'region', value: string) {
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value && !(key === 'kind' && value === 'all')) next.set(key, value)
        else next.delete(key)
        if (key !== 'kind' && value) next.delete('chart')
        if (key === 'genre' && value) next.delete('region')
        if (key === 'region' && value) next.delete('genre')
        return next
      },
      { replace: true },
    )
  }

  const clearTo = kind === 'all' ? musicTabPaths.discover : `${musicTabPaths.discover}?kind=${kind}`
  const countryChart = region ? COUNTRY_CHARTS[gridKind] : undefined
  const spotify = countryChart === 'songs-country' && isSpotifyCountry(region)
  const spotifyChart = useMusicChart('songs-spotify', { country: region, pageSize: GRID_SIZE }, { enabled: spotify })
  const source = !countryChart
    ? 'Deezer'
    : spotify && (!spotifyChart.error || metadataBusy(spotifyChart.error))
      ? 'Spotify'
      : 'Apple Music'

  return (
    <>
      <MusicHeader tab="discover" />
      <FilterBar count={t('musicFromSource', { source })}>
        <Segments
          label={t('type')}
          value={kind}
          options={[
            { value: 'all', label: t('all') },
            { value: 'albums', label: t('musicViewAlbums') },
            { value: 'songs', label: t('musicViewSongs') },
            { value: 'artists', label: t('musicViewArtists') },
          ]}
          onChange={(value) => update('kind', value)}
        />
        {fresh ? null : (
          <FilterMenu
            label={t('musicGenreFilter')}
            anyLabel={t('all')}
            value={genre}
            options={MUSIC_CHART_GENRES.map(({ key }) => ({ value: key, label: t(`musicChartGenre.${key}`) }))}
            onChange={(value) => update('genre', value)}
          />
        )}
        {fresh || !COUNTRY_CHARTS[gridKind] ? null : (
          <FilterMenu
            label={t('musicRegionFilter')}
            anyLabel={t('musicRegionAny')}
            value={region}
            options={MUSIC_CHART_COUNTRIES.map((code) => ({
              value: code,
              label: regionName.of(code.toUpperCase()) ?? code,
            }))}
            onChange={(value) => update('region', value)}
          />
        )}
        {grid ? <ClearFilters to={clearTo} label={t('filmsClearFilters')} /> : null}
      </FilterBar>
      {grid ? (
        <ChartGrid
          chartId={fresh ? 'albums-new' : spotify ? 'songs-spotify' : (countryChart ?? TOP_CHARTS[gridKind])}
          fallback={spotify ? countryChart : undefined}
          kind={fresh ? 'albums' : gridKind}
          genre={fresh || countryChart ? undefined : genreId(genre)}
          country={countryChart ? region : undefined}
        />
      ) : (
        <DiscoverRails kind={kind} />
      )}
    </>
  )
}

interface Chart {
  key: string
  title: string
  more: string
  chartId: MusicChartId
  kind: ChartKind
  genre?: number
  country?: string
  fallback?: Chart
}

function localSongs(country: string, regionName: string, t: TFunction): Chart {
  const chart = (source: string, chartId: MusicChartId): Chart => ({
    key: 'local-songs',
    title: t('musicLocalSongs', { region: regionName, source }),
    more: `${musicTabPaths.discover}?${new URLSearchParams({ kind: 'songs', region: country })}`,
    chartId,
    kind: 'songs',
    country,
  })
  const apple = chart('Apple Music', 'songs-country')
  return isSpotifyCountry(country) ? { ...chart('Spotify', 'songs-spotify'), fallback: apple } : apple
}

function chartsFor(kind: DiscoverKind, t: TFunction, local: Chart | null): Chart[] {
  const near = local ? [local] : []
  const more = (query: Record<string, string>) => `${musicTabPaths.discover}?${new URLSearchParams(query)}`
  const top = (of: ChartKind, title: string): Chart => ({
    key: `top-${of}`,
    title,
    more: more({ kind: of, chart: 'top' }),
    chartId: TOP_CHARTS[of],
    kind: of,
  })
  const fresh: Chart = {
    key: 'new',
    title: t('musicNewReleases'),
    more: more({ chart: 'new' }),
    chartId: 'albums-new',
    kind: 'albums',
  }
  const of = kind === 'all' ? 'albums' : kind
  const genres = MUSIC_DISCOVER_RAIL_GENRES[kind].map(
    (key): Chart => ({
      key: `genre-${key}`,
      title: t(`musicChartGenre.${key}`),
      more: more({ kind: of, genre: key }),
      chartId: TOP_CHARTS[of],
      kind: of,
      genre: genreId(key),
    }),
  )
  switch (kind) {
    case 'albums':
      return [fresh, top('albums', t('musicTopAlbums')), ...genres]
    case 'songs':
      return [...near, top('songs', t('musicTopSongs')), ...genres]
    case 'artists':
      return [top('artists', t('musicTopArtists')), ...genres]
    default:
      return [
        fresh,
        ...near,
        top('albums', t('musicTopAlbums')),
        top('songs', t('musicTopSongs')),
        top('artists', t('musicTopArtists')),
        ...genres,
      ]
  }
}

function DiscoverRails({ kind }: { kind: DiscoverKind }) {
  const { t, i18n } = useTranslation()
  const country = localChartCountry(navigator.languages ?? [navigator.language])
  const regionName = country && new Intl.DisplayNames([i18n.language], { type: 'region' }).of(country.toUpperCase())
  const local =
    country && kind !== 'albums' && kind !== 'artists' ? localSongs(country, regionName || country, t) : null
  const charts = chartsFor(kind, t, local)
  const tilesAt = kind === 'all' ? charts.findIndex((chart) => chart.key === 'top-artists') + 1 : -1
  return (
    <div className="pb-14">
      {charts.map((chart, index) => (
        <div key={`${kind}:${chart.key}`}>
          {index === tilesAt ? <GenreTiles /> : null}
          <ChartRail chart={chart} />
        </div>
      ))}
    </div>
  )
}

function GenreTiles() {
  const { t } = useTranslation()
  return (
    <Rail title={t('musicBrowseGenres')}>
      {MUSIC_CHART_GENRES.map(({ key }) => (
        <GenreTile
          key={key}
          genre={key}
          name={t(`musicChartGenre.${key}`)}
          to={`${musicTabPaths.discover}?${new URLSearchParams({ genre: key })}`}
        />
      ))}
    </Rail>
  )
}

function ChartRail({ chart, eager = false }: { chart: Chart; eager?: boolean }) {
  const { t } = useTranslation()
  const play = usePlayAlbum()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState(eager)

  useEffect(() => {
    if (visible) return
    const node = containerRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible])

  const query = useMusicChart(
    chart.chartId,
    { genre: chart.genre, country: chart.country, pageSize: RAIL_SIZE },
    { enabled: visible },
  )
  const items = query.data?.pages[0]?.results ?? []
  if (visible && query.error && chart.fallback && !metadataBusy(query.error))
    return <ChartRail chart={chart.fallback} eager />
  if (visible && !query.isPending && !query.error && items.length === 0) return null
  const loading = !visible || query.isPending
  return (
    <div ref={containerRef}>
      <Rail
        title={chart.title}
        action={
          <Link to={chart.more} className="font-semibold text-[14px] text-ink-2 hover:text-ink">
            {t('filmsAll')}
          </Link>
        }
      >
        {query.error ? (
          <ChartRetry retry={() => void query.refetch()} />
        ) : loading ? (
          Array.from({ length: 8 }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
            <div key={index} className="w-[168px] flex-none">
              <Skeleton
                className={`aspect-square w-full bg-glass ${chart.kind === 'artists' ? 'rounded-full' : 'rounded-[10px]'}`}
              />
              <Skeleton className="mt-2.5 h-4 w-3/4 bg-glass" />
            </div>
          ))
        ) : (
          items.map((item) => <ChartCard key={item.mediaKey} item={item} play={play} className={CARD_WIDTH} />)
        )}
      </Rail>
    </div>
  )
}

function ChartGrid({
  chartId,
  fallback,
  kind,
  genre,
  country,
}: {
  chartId: MusicChartId
  fallback?: MusicChartId
  kind: ChartKind
  genre?: number
  country?: string
}) {
  const { t } = useTranslation()
  const play = usePlayAlbum()
  const query = useMusicChart(chartId, { genre, country, pageSize: GRID_SIZE })
  const items = query.data?.pages.flatMap((page) => page.results) ?? []
  const sentinel = useRef<HTMLDivElement | null>(null)
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query
  const busy = metadataBusy(query.error)

  useEffect(() => {
    const node = sentinel.current
    if (!node || !hasNextPage || busy) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !isFetchingNextPage) void fetchNextPage()
      },
      { root: node.closest('[data-page-scroller]'), rootMargin: '480px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, busy])

  if (query.isPending) return <AlbumGridSkeleton count={18} />
  if (query.error && fallback && !metadataBusy(query.error))
    return <ChartGrid chartId={fallback} kind={kind} genre={genre} country={country} />
  if (query.error) return <ChartRetry retry={() => void query.refetch()} />
  if (items.length === 0) return <EmptyList>{t('musicDiscoverNoMatch')}</EmptyList>
  return (
    <>
      <AlbumGrid label={t(kind === 'artists' ? 'musicViewArtists' : 'filmsTabDiscover')}>
        {items.map((item) => (
          <ChartCard key={item.mediaKey} item={item} play={play} />
        ))}
      </AlbumGrid>
      <div ref={sentinel} className="flex min-h-10 items-center justify-center pb-10 text-[13px] text-ink-3">
        {isFetchingNextPage ? t('loadingMore') : hasNextPage ? null : t('noMoreMedia')}
      </div>
    </>
  )
}

function metadataBusy(error: unknown) {
  return error instanceof ApiError && error.status === 503 && error.problemType === 'metadata-busy'
}

function ChartRetry({ retry }: { retry: () => void }) {
  const { t } = useTranslation()
  return (
    <EmptyList
      action={
        <Button onClick={retry} variant="outline">
          {t('retry')}
        </Button>
      }
    >
      {t('musicDiscoverFailed')}
    </EmptyList>
  )
}

function ChartCard({
  item,
  play,
  className,
}: {
  item: MusicChartEntry
  play: ReturnType<typeof usePlayAlbum>
  className?: string
}) {
  const { t } = useTranslation()
  if (item.resourceType === 'artist') {
    return (
      <ArtistCard
        to={chartItemPath(item)}
        name={item.title}
        subtitle={null}
        coverUrl={item.thumbnailUrl}
        className={className}
      />
    )
  }
  const caption = [item.artist, movement(item.standing, t), item.held ? t('musicInLibrary') : null]
    .filter(Boolean)
    .join(' · ')
  return (
    <AlbumCard
      to={chartItemPath(item)}
      title={item.title}
      subtitle={caption || null}
      coverUrl={item.thumbnailUrl}
      saveKey={albumSaveKey(item.pageKey)}
      onPlay={item.held ? () => void play(item.pageKey) : undefined}
      holding={item.held ? 'held' : null}
      className={className}
    />
  )
}

function movement(standing: MusicChartStanding | null, t: (key: string) => string): string | null {
  if (!standing) return null
  if (standing.entry) return t(standing.entry === 'new' ? 'musicChartNew' : 'musicChartReturning')
  if (!standing.move) return null
  return standing.move > 0 ? `▲${standing.move}` : `▼${-standing.move}`
}

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}
