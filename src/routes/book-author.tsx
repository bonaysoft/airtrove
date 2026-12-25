import { bookAuthorKey, isLegacyBookAuthorId } from '@shared/book-address'
import { isAirMetaId } from '@shared/media-key'
import type { LibraryBook } from '@shared/types/library'
import type { RequestSummary } from '@shared/types/requests'
import { Download, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate, useParams } from 'react-router'
import { AuthorRequestDialog, type AuthorWorkEntry, stillToGet } from '@/features/books/author-request-dialog'
import { authorPath, bookPath, lastFormat } from '@/features/books/book-format'
import { BookPoster } from '@/features/books/books-chrome'
import { FollowControl } from '@/features/follows/follow-control'
import { mediaFailureMessage, requestLine } from '@/features/requests/request-status'
import { EmptyList, PosterGrid, PosterGridSkeleton } from '@/features/title/films-chrome'
import { brandClassName, primaryClassName, quietClassName, TopBar } from '@/routes/title-page'
import { useLibraryBooksByAuthor } from '@/shared/lib/hooks/use-book-queries'
import { useHoldingFilter } from '@/shared/lib/hooks/use-holding-filter'
import { useBookAuthor, useBookAuthorWorks } from '@/shared/lib/hooks/use-resource-queries'
import { useMarkFollowSeen } from '@/shared/lib/hooks/use-subscription-queries'
import { cn } from '@/shared/lib/utils'
import { HoldingFilter } from '@/shared/ui/holding-filter'
import { Skeleton } from '@/shared/ui/skeleton'
import { TextExcerpt } from '@/shared/ui/text-excerpt'

export function BookAuthorPage() {
  const { t } = useTranslation()
  const { id = '' } = useParams()
  const valid = isAirMetaId(id) || isLegacyBookAuthorId(id)
  const details = useBookAuthor(valid ? id : '')
  const navigate = useNavigate()
  const { search, state: locationState } = useLocation()
  const author = valid ? (details.data ?? null) : null
  const state = useLibraryBooksByAuthor(details.isPlaceholderData ? '' : (author?.id ?? ''))
  const works = useBookAuthorWorks(author && !details.isPlaceholderData ? author.id : null, 24, true)
  const [requesting, setRequesting] = useState(false)
  useMarkFollowSeen(state.data?.follow)
  const canonical = author && !details.isPlaceholderData && author.id !== id ? author.id : null
  useEffect(() => {
    if (canonical) navigate(`${authorPath(canonical)}${search}`, { replace: true, state: locationState })
  }, [canonical, navigate, search, locationState])

  if (valid && details.isPending) return <AuthorSkeleton />
  if (!author) {
    return (
      <>
        <TopBar />
        <div className="pt-[calc(4rem+var(--safe-top))]">
          <EmptyList>{mediaFailureMessage(details.error, t) ?? t('mediaNotFound')}</EmptyList>
        </div>
      </>
    )
  }
  const followKey = bookAuthorKey(author.id)
  const years = author.birthYear ? `${author.birthYear}–${author.deathYear ?? ''}` : null
  const facts = [years, ...author.alternateNames.slice(0, 2)].filter(Boolean).join(' · ')
  const mine = state.data?.items ?? []
  const entries = authorEntries(
    mine,
    (works.data?.pages ?? []).flatMap((page) => page.results),
    state.data?.requests ?? [],
  )
  const follow = state.data?.follow ?? null
  const missing = entries.filter(stillToGet).length

  return (
    <div className="relative">
      <TopBar />
      <div className="relative isolate grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-8 sm:grid-cols-[200px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] sm:pb-10 lg:grid-cols-[240px_1fr]">
        {author.photoUrl ? (
          <div
            aria-hidden="true"
            className="absolute inset-0 -z-10 bg-center bg-cover opacity-35 blur-[70px] saturate-[1.2] [mask-image:linear-gradient(black_30%,transparent)]"
            style={{ backgroundImage: `url(${author.photoUrl})` }}
          />
        ) : null}
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_20%,transparent))]"
        />
        <AuthorPhoto
          url={author.photoUrl}
          className="mx-auto aspect-[3/4] w-[180px] rounded-xl shadow-[0_24px_60px_color-mix(in_srgb,var(--shadow)_55%,transparent)] sm:mx-0 sm:w-[200px] lg:w-[240px]"
        />
        <div className="min-w-0">
          <small className="font-semibold text-[13px] text-ink-2">{t('bookAuthor')}</small>
          <h1 className="mt-2 font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[52px]">
            {author.name}
          </h1>
          {facts ? <div className="mt-2.5 text-[14px] text-ink-2 tabular-nums">{facts}</div> : null}
          {author.biography ? (
            <TextExcerpt
              text={author.biography.text}
              title={author.name}
              label={t('textExcerptLabel')}
              source={{ label: t(`bookAuthorBioSource_${author.biography.source}`), url: author.biography.url }}
              className="mt-4"
            />
          ) : null}
          <div className="mt-6 flex flex-wrap gap-3">
            {followKey && missing > 0 ? (
              <button
                type="button"
                onClick={() => setRequesting(true)}
                className={cn(primaryClassName, mine.length > 0 ? quietClassName : brandClassName)}
              >
                <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
                {t('titleGet')}
              </button>
            ) : null}
            {followKey ? (
              <FollowControl
                subject="author"
                subjectKey={followKey}
                name={author.name}
                follow={state.data ? state.data.follow : undefined}
                look="pill"
              />
            ) : null}
          </div>
        </div>
      </div>
      <AuthorWorks
        entries={entries}
        mine={mine}
        total={Math.max(works.data?.pages[0]?.totalResults ?? 0, entries.length)}
        works={works}
      />
      {followKey ? (
        <AuthorRequestDialog
          open={requesting}
          author={{ followKey, name: author.name, photoUrl: author.photoUrl }}
          following={follow?.mode ?? null}
          entries={entries}
          onClose={() => setRequesting(false)}
        />
      ) : null}
    </div>
  )
}

function authorEntries(
  mine: LibraryBook[],
  works: Array<{ mediaKey: string; title: string; coverUrl: string | null; firstPublishYear: number | null }>,
  requests: RequestSummary[],
): AuthorWorkEntry[] {
  const open = (mediaKey: string) => requests.filter((request) => request.mediaKey === mediaKey)
  const held = new Set(mine.map((book) => book.mediaKey))
  return [
    ...mine.map((book) => ({
      mediaKey: book.mediaKey,
      title: book.title,
      coverUrl: book.coverUrl,
      year: book.firstPublishYear,
      heldFormats: book.formats,
      requests: open(book.mediaKey),
    })),
    ...works
      .filter((work) => !held.has(work.mediaKey))
      .map((work) => ({
        mediaKey: work.mediaKey,
        title: work.title,
        coverUrl: work.coverUrl,
        year: work.firstPublishYear,
        heldFormats: [],
        requests: open(work.mediaKey),
      })),
  ]
}

function AuthorWorks({
  entries,
  mine,
  total,
  works,
}: {
  entries: AuthorWorkEntry[]
  mine: LibraryBook[]
  total: number
  works: ReturnType<typeof useBookAuthorWorks>
}) {
  const { t, i18n } = useTranslation()
  const [filter, setFilter] = useHoldingFilter()
  const heldKeys = new Set(mine.map((book) => book.mediaKey))
  const counts = { all: total, held: mine.length, missing: Math.max(total - mine.length, 0) }
  const shown = entries.filter((entry) =>
    filter === 'all' ? true : filter === 'held' ? heldKeys.has(entry.mediaKey) : !heldKeys.has(entry.mediaKey),
  )
  return (
    <section aria-label={t('bookAuthorWorks')} className="pb-12">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 px-4 pt-2 sm:px-[56px]">
        <h2 className="font-bold text-[20px] text-ink">{t('bookAuthorWorks')}</h2>
        <HoldingFilter value={filter} counts={counts} onChange={setFilter} />
      </div>
      {works.isPending && entries.length === 0 ? <PosterGridSkeleton count={6} /> : null}
      {works.error ? <EmptyList>{t('bookAuthorWorksFailed')}</EmptyList> : null}
      {!works.isPending && shown.length === 0 && !works.error ? (
        <p className="px-4 pt-6 text-[14px] text-ink-3 sm:px-[56px]">{t('authorWorksEmpty')}</p>
      ) : null}
      {shown.length > 0 ? (
        <PosterGrid>
          {shown.map((entry) => {
            const book = mine.find((item) => item.mediaKey === entry.mediaKey)
            const request = entry.requests[0] ?? null
            const year = entry.year ? String(entry.year) : null
            return (
              <BookPoster
                key={entry.mediaKey}
                to={book ? bookPath(book.mediaKey, lastFormat(book)) : bookPath(entry.mediaKey)}
                mediaKey={entry.mediaKey}
                title={entry.title}
                coverUrl={entry.coverUrl}
                sub={[book ? t('bookInLibrary') : request ? requestLine(request, t, i18n.language) : null, year]
                  .filter(Boolean)
                  .join(' · ')}
                subTone={book ? 'ready' : request ? 'in-flight' : undefined}
              />
            )
          })}
        </PosterGrid>
      ) : null}
      {works.hasNextPage && filter !== 'held' ? (
        <div className="flex justify-center px-4 pt-2">
          <button
            type="button"
            disabled={works.isFetchingNextPage}
            onClick={() => void works.fetchNextPage()}
            className="h-10 rounded-full bg-glass px-5 font-semibold text-[14px] text-ink transition-colors hover:bg-glass-hover disabled:opacity-60"
          >
            {t('bookAuthorLoadMore')}
          </button>
        </div>
      ) : null}
    </section>
  )
}

function AuthorPhoto({ url, className }: { url: string | null; className?: string }) {
  const [failed, setFailed] = useState(false)
  if (!url || failed) {
    return (
      <span className={cn('grid place-items-center bg-ground-raise text-ink-3', className)}>
        <UserRound className="size-1/3" strokeWidth={1.4} aria-hidden="true" />
      </span>
    )
  }
  return (
    <img
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      className={cn('object-cover object-top', className)}
      onError={() => setFailed(true)}
    />
  )
}

function AuthorSkeleton() {
  return (
    <div className="relative">
      <TopBar />
      <div className="grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-6 sm:grid-cols-[200px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] lg:grid-cols-[240px_1fr]">
        <Skeleton className="mx-auto aspect-[3/4] w-[180px] rounded-xl bg-glass sm:mx-0 sm:w-[200px] lg:w-[240px]" />
        <div>
          <Skeleton className="h-4 w-16 bg-glass" />
          <Skeleton className="mt-3 h-12 w-2/3 bg-glass" />
          <Skeleton className="mt-6 h-20 w-full max-w-[680px] bg-glass" />
        </div>
      </div>
    </div>
  )
}
