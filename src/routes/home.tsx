import type { RecentLibraryTitle } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { RequestSummary } from '@shared/types/requests'
import type { ContinueWatchingItem } from '@shared/types/shelf'
import { Info, Play } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { GlobalSearchTrigger } from '@/app/app-shell/global-search'
import { PageHeader } from '@/app/app-shell/page-header'
import { SidebarButton } from '@/app/app-shell/sidebar-drawer'
import { TopbarActions } from '@/app/app-shell/topbar-actions'
import { getTmdbLanguage } from '@/app/i18n'
import { useAuth } from '@/app/providers/auth'
import { bookPath } from '@/features/books/book-format'
import { BookPoster } from '@/features/books/books-chrome'
import { AlbumCard } from '@/features/music/music-chrome'
import { albumSaveKey, chartItemPath } from '@/features/music/music-format'
import { PlayRequestLink } from '@/features/requests/request-actions'
import { isAlert, requestHref, requestLine, requestScope } from '@/features/requests/request-status'
import { EmptyList, MissingTitlePoster } from '@/features/title/films-chrome'
import { Poster, titlePath } from '@/features/title/poster'
import {
  continueWatchingLine,
  continueWatchingPath,
  continueWatchingTitlePath,
  recentlyAddedLine,
  TOP_RATED_COLLECTION,
  TOP_RATED_MIN,
  timeLeftLabel,
  watchedPercent,
} from '@/shared/lib/home'
import { useCollection } from '@/shared/lib/hooks/use-collection-queries'
import { useRecentLibraryTitles, useTrendingMedia } from '@/shared/lib/hooks/use-media-queries'
import { useContinueWatching } from '@/shared/lib/hooks/use-playback-queries'
import { requestProgress, useRequests } from '@/shared/lib/hooks/use-request-queries'
import { useBookSearch, useMusicChart } from '@/shared/lib/hooks/use-resource-queries'
import { cn } from '@/shared/lib/utils'
import { ScrollRow } from '@/shared/ui/scroll-row'
import { Skeleton } from '@/shared/ui/skeleton'

const ACTIVE_REQUESTS = { group: 'active' } as const
const DISCOVERY_CARD_CLASS = 'w-[148px] flex-none snap-start sm:w-[168px]'

export function HomePage() {
  const { i18n, t } = useTranslation()
  const { user } = useAuth()
  const language = getTmdbLanguage(i18n.language)
  const continueWatching = useContinueWatching(language)
  const recent = useRecentLibraryTitles(language)
  const requests = useRequests(ACTIVE_REQUESTS, user.id)
  const topRatedCollection = useCollection({ id: TOP_RATED_COLLECTION }, getTmdbLanguage(i18n.language))
  const trending = useTrendingMedia(getTmdbLanguage(i18n.language))
  const albumChart = useMusicChart('albums-top', { pageSize: 20 })
  const bookChart = useBookSearch('', { mode: 'trending', period: 'weekly', pageSize: 24 })

  const resumable = continueWatching.data?.items ?? []
  const recentItems = recent.data?.items ?? []
  const requestItems = requests.data?.pages[0]?.items ?? []
  const requestTotal = requests.data?.pages[0]?.total ?? 0
  const topRated = (topRatedCollection.data?.parts ?? []).slice(0, 20).map((part) => part.media)
  const albums = albumChart.data?.pages[0]?.results ?? []
  const books = bookChart.data?.pages[0]?.results ?? []
  const stageLoading = continueWatching.isPending || (resumable.length === 0 && recent.isPending)
  const stage = resumable[0] ? (
    <ContinueStage item={resumable[0]} />
  ) : recentItems[0] ? (
    <AddedStage title={recentItems[0]} />
  ) : null

  return (
    <div className="pb-14">
      {stageLoading ? <StageSkeleton /> : stage}
      {!stageLoading && !stage ? <PageHeader title={t('navHome')} /> : null}

      {resumable.length > 0 ? (
        <HomeRow title={t('homeContinueWatching')}>
          {resumable.map((item) => (
            <ContinueCard key={`${item.kind}:${item.tmdbId}`} item={item} />
          ))}
        </HomeRow>
      ) : null}

      {requestItems.length > 0 ? (
        <HomeSection
          title={t('homeMyRequests')}
          note={t('homeRequestsOnTheWay', { count: requestTotal })}
          action={<RowLink to="/requests">{t('homeAllRequests')}</RowLink>}
        >
          <ul className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {requestItems.slice(0, 3).map((request) => (
              <RequestCard key={request.id} request={request} />
            ))}
          </ul>
        </HomeSection>
      ) : null}

      {recentItems.length > 0 ? (
        <HomeRow
          title={t('homeRecentlyAdded')}
          action={<RowLink to="/films">{t('homeLibraryLink')}</RowLink>}
          label={t('homeRecentlyAdded')}
        >
          {recentItems.map((title) => (
            <RecentPoster key={title.mediaKey} title={title} sub={recentlyAddedLine(title, t)} />
          ))}
        </HomeRow>
      ) : null}

      {topRated.length > 0 ? (
        <HomeRow
          title={t('homeTopRated')}
          note={t('homeTopRatedNote', { min: TOP_RATED_MIN })}
          action={<RowLink to="/films?kind=collections">{t('homeTopRatedLink')}</RowLink>}
        >
          {topRated.map((item) => (
            <RowPoster key={`${item.kind}:${item.id}`} item={item} />
          ))}
        </HomeRow>
      ) : null}

      {trending.data && trending.data.length > 0 ? (
        <HomeRow
          title={t('homeTrending')}
          note={t('homeTrendingNote')}
          action={<RowLink to="/films/discover">{t('homeTrendingLink')}</RowLink>}
        >
          {trending.data.map((item) => (
            <RowPoster key={`${item.kind}:${item.id}`} item={item} />
          ))}
        </HomeRow>
      ) : null}

      {albums.length > 0 ? (
        <HomeRow
          title={t('homePopularAlbums')}
          note={t('homePopularAlbumsNote')}
          action={<RowLink to="/music/discover?kind=albums&chart=top">{t('homeTrendingLink')}</RowLink>}
        >
          {albums.map((album) => (
            <li key={album.mediaKey} className={DISCOVERY_CARD_CLASS}>
              <AlbumCard
                to={chartItemPath(album)}
                title={album.title}
                subtitle={album.artist}
                coverUrl={album.thumbnailUrl}
                saveKey={albumSaveKey(album.pageKey)}
                holding={album.held ? 'held' : null}
              />
            </li>
          ))}
        </HomeRow>
      ) : null}

      {books.length > 0 ? (
        <HomeRow
          title={t('homeTrendingBooks')}
          note={t('homeTrendingBooksNote')}
          action={<RowLink to="/books/discover?chart=trending">{t('homeTrendingLink')}</RowLink>}
        >
          {books.map((book) => (
            <li key={book.mediaKey} className={DISCOVERY_CARD_CLASS}>
              <BookPoster
                to={bookPath(book.mediaKey)}
                mediaKey={book.mediaKey}
                title={book.title}
                author={book.authors[0] ?? null}
                coverUrl={book.coverUrl}
              />
            </li>
          ))}
        </HomeRow>
      ) : null}

      {!stageLoading && !stage && !recent.isPending && recentItems.length === 0 ? (
        <EmptyList
          action={
            <Link to="/films/discover" className="font-semibold text-[14px] text-ink underline">
              {t('homeTrendingLink')}
            </Link>
          }
        >
          {t('homeEmpty')}
        </EmptyList>
      ) : null}
    </div>
  )
}

function ContinueStage({ item }: { item: ContinueWatchingItem }) {
  const { t } = useTranslation()
  const episodeTitle = item.episodeTitle
  const left = timeLeftLabel(item, t)
  const percent = watchedPercent(item)
  return (
    <Stage logoUrl={item.logoUrl} title={item.title} backdropUrl={item.backdropUrl}>
      {item.kind === 'episode' && item.seasonNumber !== null && item.episodeNumber !== null ? (
        <p className="font-semibold text-[16px] text-ink tabular-nums">
          {t('homeHeroEpisode', { season: item.seasonNumber, episode: item.episodeNumber })}
          {episodeTitle ? <span className="ml-2 font-medium text-ink-2">{episodeTitle}</span> : null}
        </p>
      ) : null}
      {percent > 0 ? (
        <div
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          className="mt-3.5 h-1 w-full max-w-[360px] rounded-sm bg-ink/20"
        >
          <span className="block h-full rounded-sm bg-brand" style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      <div className="mt-5 flex items-center gap-3">
        <Link to={continueWatchingPath(item)} className={primaryClassName}>
          <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
          <span className="truncate tabular-nums">{left ? t('playResumeLeft', { left }) : t('playResume')}</span>
        </Link>
        <DetailsLink to={continueWatchingTitlePath(item)} />
      </div>
    </Stage>
  )
}

function AddedStage({ title }: { title: RecentLibraryTitle }) {
  const { t } = useTranslation()
  const isMovie = title.kind === 'movie'
  return (
    <Stage
      logoUrl={title.media?.logoUrl}
      title={title.media?.title ?? t('unknown')}
      backdropUrl={title.media?.backdropUrl ?? null}
    >
      <p className="font-medium text-[15px] text-ink-2">
        {t('homeRecentlyAdded')} · {recentlyAddedLine(title, t)}
      </p>
      <div className="mt-5 flex items-center gap-3">
        <Link to={isMovie ? `/watch/movie/${title.id}` : titlePath(title)} className={primaryClassName}>
          <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
          <span className="truncate">{isMovie ? t('homePlay') : t('homeOpenSeries')}</span>
        </Link>
        {isMovie ? <DetailsLink to={titlePath(title)} /> : null}
      </div>
    </Stage>
  )
}

const primaryClassName =
  'inline-flex h-[52px] min-w-0 items-center justify-center gap-2.5 rounded-xl bg-brand px-6 font-bold text-[17px] text-brand-ink leading-none whitespace-nowrap shadow-[0_0_32px_color-mix(in_srgb,var(--brand)_18%,transparent)] transition hover:brightness-105 focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2 max-sm:flex-1 sm:pr-[30px]'

function DetailsLink({ to }: { to: string }) {
  const { t } = useTranslation()
  return (
    <Link
      to={to}
      aria-label={t('homeTitleDetails')}
      title={t('homeTitleDetails')}
      className="grid size-[52px] shrink-0 place-items-center rounded-xl bg-glass-hover text-ink backdrop-blur-xl transition-colors hover:bg-ink/20"
    >
      <Info className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
    </Link>
  )
}

function Stage({
  logoUrl,
  title,
  backdropUrl,
  children,
}: {
  logoUrl?: string | null
  title: string
  backdropUrl: string | null
  children: ReactNode
}) {
  return (
    <section
      aria-label={title}
      data-theme="dark"
      className="relative isolate flex h-[64vh] bg-ground overflow-hidden min-h-[460px] items-end px-4 pb-7 sm:h-[72vh] sm:min-h-[520px] sm:px-[56px] sm:pb-12"
    >
      {backdropUrl ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-20 animate-[stage-reveal_1.6s_cubic-bezier(0.22,1,0.36,1)_both] bg-[center_30%] bg-cover bg-no-repeat"
          style={{ backgroundImage: `url(${stageImage(backdropUrl)})` }}
        />
      ) : null}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[linear-gradient(90deg,color-mix(in_srgb,var(--ground)_90%,transparent),color-mix(in_srgb,var(--ground)_45%,transparent)_40%,transparent_70%),linear-gradient(0deg,var(--ground),transparent_45%)]"
      />
      <StageHeader />
      <div className="w-full max-w-[620px]">
        <h1 className="mb-[18px]">
          {logoUrl ? (
            <img
              src={logoUrl}
              alt={title}
              className="block max-h-[100px] max-w-[72%] object-contain object-bottom-left drop-shadow-[0_4px_24px_color-mix(in_srgb,var(--shadow)_50%,transparent)] sm:max-h-[130px] sm:max-w-[420px]"
            />
          ) : (
            <span className="block font-bold text-[40px] text-ink leading-[1.05] tracking-[-0.02em] sm:text-[56px]">
              {title}
            </span>
          )}
        </h1>
        {children}
      </div>
    </section>
  )
}

function stageImage(url: string): string {
  return url.replace(/\/t\/p\/w\d+\//, '/t/p/original/')
}

function StageHeader() {
  return (
    <header className="absolute inset-x-0 top-0 z-20 flex h-bar items-center gap-3 px-4 sm:px-8">
      <SidebarButton />
      <span className="flex-1" />
      <GlobalSearchTrigger className="hidden w-[320px] md:inline-flex" />
      <GlobalSearchTrigger compact className="md:hidden" />
      <TopbarActions />
    </header>
  )
}

function StageSkeleton() {
  return (
    <div className="relative flex h-[64vh] min-h-[460px] items-end px-4 pb-7 sm:h-[72vh] sm:min-h-[520px] sm:px-[56px] sm:pb-12">
      <StageHeader />
      <div className="w-full max-w-[420px]" aria-busy="true">
        <Skeleton className="h-24 w-3/4 bg-glass" />
        <Skeleton className="mt-5 h-[52px] w-56 rounded-xl bg-glass" />
      </div>
    </div>
  )
}

function HomeSection({
  title,
  note,
  action,
  children,
}: {
  title: string
  note?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="px-4 pt-8 sm:px-[56px] sm:pt-10">
      <div className="mb-4 flex items-baseline gap-4">
        <h2 className="font-bold text-[20px] text-ink tracking-[-0.01em]">{title}</h2>
        {note ? <small className="truncate font-medium text-[14px] text-ink-3">{note}</small> : null}
        {action ? <span className="ml-auto shrink-0">{action}</span> : null}
      </div>
      {children}
    </section>
  )
}

function HomeRow({
  title,
  note,
  action,
  label,
  children,
}: {
  title: string
  note?: string
  action?: ReactNode
  label?: string
  children: ReactNode
}) {
  return (
    <HomeSection title={title} note={note} action={action}>
      <ScrollRow as="ul" label={label} className="gap-4">
        {children}
      </ScrollRow>
    </HomeSection>
  )
}

function RowLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="font-semibold text-[14px] text-ink-2 transition-colors hover:text-ink">
      {children}
    </Link>
  )
}

function ContinueCard({ item }: { item: ContinueWatchingItem }) {
  const { t } = useTranslation()
  const art = item.backdropUrl ?? item.stillUrl
  const logo = item.logoUrl
  const percent = watchedPercent(item)
  const line = continueWatchingLine(item, t)
  return (
    <li className="group/item relative w-[240px] flex-none snap-start sm:w-[300px]">
      <Link to={continueWatchingTitlePath(item)} className="group/card block focus-visible:outline-none">
        <div
          data-theme="dark"
          className="relative aspect-video overflow-hidden rounded-[10px] bg-ground-raise shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)] transition-transform duration-400 ease-out-quint group-hover/item:-translate-y-[3px] group-focus-visible/card:outline-2 group-focus-visible/card:outline-brand"
        >
          {art ? <img src={art} alt="" loading="lazy" className="size-full object-cover" /> : null}
          <span
            aria-hidden="true"
            className="absolute inset-0 bg-[linear-gradient(0deg,color-mix(in_srgb,var(--ground)_75%,transparent),transparent_55%)]"
          />
          {logo ? (
            <img
              src={logo}
              alt=""
              loading="lazy"
              className="absolute bottom-3.5 left-3.5 max-h-11 max-w-[55%] object-contain object-bottom-left"
            />
          ) : null}
          <span
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            className="absolute inset-x-0 bottom-0 h-[3px] bg-ink/20"
          >
            <span className="block h-full bg-brand" style={{ width: `${percent}%` }} />
          </span>
        </div>
        <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{item.title}</b>
        {line ? <span className="mt-0.5 block truncate text-[13px] text-ink-3 tabular-nums">{line}</span> : null}
      </Link>
      <div
        data-theme="dark"
        className="pointer-events-none absolute inset-x-0 top-0 aspect-video transition-transform duration-400 ease-out-quint group-hover/item:-translate-y-[3px]"
      >
        <Link
          to={continueWatchingPath(item)}
          aria-label={t('homeResumeTitle', { title: item.title })}
          title={t('playResume')}
          className="pointer-events-auto absolute right-3 bottom-3.5 grid size-11 place-items-center rounded-full bg-ink/90 text-ground shadow-[0_6px_18px_color-mix(in_srgb,var(--shadow)_50%,transparent)] backdrop-blur-md transition hover:scale-105 hover:bg-brand hover:text-brand-ink focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2"
        >
          <Play className="ml-0.5 size-[18px] fill-current" aria-hidden="true" />
        </Link>
      </div>
    </li>
  )
}

function RowPoster({ item }: { item: MediaSearchItem }) {
  return (
    <li className="flex-none snap-start">
      <Poster item={item} />
    </li>
  )
}

function RecentPoster({ title, sub }: { title: RecentLibraryTitle; sub: string }) {
  return (
    <li className="w-[168px] flex-none snap-start">
      {title.media ? (
        <Poster item={title.media} sub={sub} className="w-full" />
      ) : (
        <MissingTitlePoster kind={title.kind} id={title.id} sub={sub} />
      )}
    </li>
  )
}

function RequestCard({ request }: { request: RequestSummary }) {
  const { i18n, t } = useTranslation()
  const scope = requestScope(request, t)
  const progress = request.stage === 'downloading' ? requestProgress(request) : null
  return (
    <li className="flex items-center gap-3.5 rounded-xl bg-glass p-3">
      <Link to={requestHref(request)} className="flex min-w-0 flex-1 items-center gap-3.5">
        <span
          aria-hidden="true"
          className={cn(
            'block w-14 flex-none rounded-[7px] bg-center bg-cover bg-ground-raise',
            request.kind === 'music' ? 'h-14' : 'h-[84px]',
          )}
          style={request.imageUrl ? { backgroundImage: `url("${request.imageUrl}")` } : undefined}
        />
        <span className="min-w-0">
          <b className="block truncate font-semibold text-[15px] text-ink">
            {request.title}
            {scope ? ` · ${scope}` : ''}
          </b>
          <span
            className={cn(
              'mt-1.5 flex items-center gap-[7px] text-[13px] text-ink-2',
              isAlert(request) && 'text-danger',
            )}
          >
            <i
              aria-hidden="true"
              className={cn(
                'size-[7px] shrink-0 rounded-full',
                request.stage === 'downloading' || request.stage === 'waiting' ? 'bg-in-flight' : 'bg-ink-2',
              )}
            />
            <span className="truncate">{requestLine(request, t, i18n.language)}</span>
          </span>
          {progress !== null ? (
            <span
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
              className="mt-2 block h-[3px] w-40 max-w-full rounded-sm bg-ink/15"
            >
              <span className="block h-full rounded-sm bg-in-flight" style={{ width: `${progress}%` }} />
            </span>
          ) : null}
        </span>
      </Link>
      {request.stage === 'downloading' ? <PlayRequestLink request={request} label={t('requestPlayNow')} /> : null}
    </li>
  )
}
