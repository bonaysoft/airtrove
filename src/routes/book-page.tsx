import { bookKeyFromAddress, legacyBookKey } from '@shared/book-address'
import type { BookFormat, BookProgress, LibraryBookDetails, LibraryBookFile } from '@shared/types/library'
import type { BookDetails } from '@shared/types/metadata'
import type { RequestSummary } from '@shared/types/requests'
import {
  BookOpen,
  ChevronDown,
  Clock3,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  Headphones,
  Play,
  Search,
} from 'lucide-react'
import { Fragment, type ReactNode, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useAuth } from '@/app/providers/auth'
import { useMusicPlayer } from '@/app/providers/music-player'
import { authorPath, bookPath, formatSize, readerPath } from '@/features/books/book-format'
import { BookCover, BookPoster } from '@/features/books/books-chrome'
import { RequestRefusal, useRequestComposer } from '@/features/requests/request-composer'
import { mediaFailureMessage } from '@/features/requests/request-status'
import { EmptyList } from '@/features/title/films-chrome'
import { SaveMarkIcon, SaveMarkMenu, saveMarkLabel } from '@/features/title/save-mark'
import { ActionSibling, brandClassName, primaryClassName, quietClassName, TopBar } from '@/routes/title-page'
import {
  audiobookChapters,
  audiobookParts,
  useAudiobookFileChapters,
  useBookPageState,
  usePlayAudiobook,
} from '@/shared/lib/hooks/use-book-queries'
import { isRequestDownloadActive, requestProgress } from '@/shared/lib/hooks/use-request-queries'
import { useBookAuthorWorks, useBookDetails } from '@/shared/lib/hooks/use-resource-queries'
import { routeBookPreview } from '@/shared/lib/media-preview'
import { openExternal } from '@/shared/lib/open-external'
import { getBookReleaseSearchContext } from '@/shared/lib/release-search-context'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'
import { Skeleton } from '@/shared/ui/skeleton'
import { TextExcerpt } from '@/shared/ui/text-excerpt'

const menuItemClassName = 'gap-2.5 rounded-lg px-2.5 py-2 text-[14px]'

export function BookPage() {
  const { t } = useTranslation()
  const { key: address = '' } = useParams()
  const key = bookKeyFromAddress(address) ?? legacyBookKey(address) ?? ''
  const { search, state: routeState } = useLocation()
  const preview = useMemo(() => routeBookPreview(routeState, key), [routeState, key])
  const details = useBookDetails(key, { preview })
  const book = key ? (details.data ?? null) : null
  const previewing = details.isPlaceholderData && details.data === preview
  const navigate = useNavigate()
  const canonical = book && !details.isPlaceholderData && book.mediaKey !== key ? book.mediaKey : null
  useEffect(() => {
    if (canonical) navigate(`${bookPath(canonical)}${search}`, { replace: true })
  }, [canonical, navigate, search])
  const state = useBookPageState(details.isPlaceholderData ? null : (book?.mediaKey ?? null))
  const requests = state.data?.requests ?? []
  const request = requests.find((item) => item.bookFormat === null) ?? requests[0] ?? null
  const held = state.data?.book && state.data.files ? { book: state.data.book, files: state.data.files } : null
  const ebook = held?.files.filter((file) => file.format === 'ebook') ?? []
  const audiobook = held?.files.filter((file) => file.format === 'audiobook') ?? []

  if (key && details.isPending) return <BookSkeleton />
  if (!book) {
    return (
      <>
        <TopBar />
        <div className="pt-[calc(4rem+var(--safe-top))]">
          <EmptyList>{mediaFailureMessage(details.error, t) ?? t('mediaNotFound')}</EmptyList>
        </div>
      </>
    )
  }

  const progressOf = (format: BookFormat) => held?.book.progress.find((item) => item.format === format) ?? null
  const reading = ebook.length > 0 ? progressOf('ebook') : null
  const listened = audiobook.length > 0 ? progressOf('audiobook') : null
  const meta = [
    book.firstPublishYear,
    book.pageCount ? t('bookPageCount', { count: book.pageCount }) : null,
    book.publisher,
    book.series,
  ]
    .filter(Boolean)
    .join(' · ')
  const authors = book.authorRefs?.length ? book.authorRefs : book.authors.map((name) => ({ name, id: null }))
  const lead = authors[0] ?? null
  const translators = book.translators?.length ? t('bookTranslatedBy', { names: book.translators.join(', ') }) : null

  return (
    <div className="relative">
      <TopBar />
      <div className="relative isolate grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-6 sm:grid-cols-[200px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] sm:pb-9 lg:grid-cols-[260px_1fr] lg:gap-11">
        {book.coverUrl ? (
          <div
            aria-hidden="true"
            className="absolute inset-0 -z-10 bg-center bg-cover opacity-30 blur-[70px] saturate-[1.2] [mask-image:linear-gradient(black_30%,transparent)]"
            style={{ backgroundImage: `url(${book.coverUrl})` }}
          />
        ) : null}
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_20%,transparent))]"
        />
        <BookCover
          url={book.coverUrl}
          className="mx-auto aspect-[2/3] w-[180px] rounded-lg shadow-[0_24px_60px_color-mix(in_srgb,var(--shadow)_55%,transparent)] sm:mx-0 sm:w-[200px] lg:w-[260px]"
        />
        <div className="min-w-0">
          <small className="font-semibold text-[13px] text-ink-2">{t('book')}</small>
          <h1 className="mt-2 font-bold text-[34px] text-ink leading-none tracking-[-0.02em] sm:text-[52px]">
            {book.title}
          </h1>
          {book.originalTitle ? <div className="mt-2 text-[15px] text-ink-3">{book.originalTitle}</div> : null}
          <div className="mt-2.5 font-semibold text-[17px] text-ink">
            {authors.length === 0
              ? t('unknown')
              : authors.slice(0, 3).map((author, index) => (
                  <Fragment key={`${author.id ?? ''}${author.name}`}>
                    {index > 0 ? ', ' : null}
                    {author.id ? (
                      <Link to={authorPath(author.id)} className="hover:underline">
                        {author.name}
                      </Link>
                    ) : (
                      author.name
                    )}
                  </Fragment>
                ))}
            {translators ? ` · ${translators}` : null}
          </div>
          {meta ? <div className="mt-2.5 text-[14px] text-ink-2 tabular-nums">{meta}</div> : null}
          {book.rating ? <BookRatingLine rating={book.rating} /> : null}
          {previewing ? (
            <div role="status" aria-label={t('loading')}>
              <Skeleton className="mt-4 h-4 w-full max-w-[560px] bg-glass" />
              <Skeleton className="mt-2 h-4 w-4/5 max-w-[460px] bg-glass" />
              <Skeleton className="mt-6 h-[52px] w-56 rounded-xl bg-glass" />
            </div>
          ) : (
            <>
              {book.description ? (
                <TextExcerpt
                  text={book.description}
                  title={book.title}
                  label={t('textExcerptLabel')}
                  className="mt-4"
                />
              ) : null}
              <BookActions
                book={book}
                held={held}
                ebook={ebook}
                audiobook={audiobook}
                request={request}
                reading={Boolean(reading)}
                listened={Boolean(listened)}
              />
              <HeldFormats ebook={ebook} audiobook={audiobook} reading={reading} listened={listened} />
            </>
          )}
        </div>
      </div>
      {held && audiobook.length > 0 ? <ChapterList details={held} /> : null}
      {lead?.id && !previewing ? <MoreByAuthor author={lead.name} authorId={lead.id} current={book.mediaKey} /> : null}
    </div>
  )
}

function BookRatingLine({ rating }: { rating: NonNullable<BookDetails['rating']> }) {
  const { t, i18n } = useTranslation()
  const votes = new Intl.NumberFormat(i18n.language).format(rating.votes)
  const label = (
    <>
      <span className="font-semibold text-ink">{t(`bookRatingSource_${rating.source}`)}</span>{' '}
      <span className="font-semibold text-ink">{rating.value.toFixed(1)}</span>
      <span className="text-ink-3">/{rating.scale}</span>
      <span className="text-ink-3"> · {t('bookRatingVotes', { count: rating.votes, votes })}</span>
    </>
  )
  return (
    <div className="mt-1.5 text-[14px] tabular-nums">
      {rating.url ? (
        <a href={rating.url} target="_blank" rel="noreferrer" className="hover:underline">
          {label}
        </a>
      ) : (
        label
      )}
    </div>
  )
}

function HeldFormats({
  ebook,
  audiobook,
  reading,
  listened,
}: {
  ebook: LibraryBookFile[]
  audiobook: LibraryBookFile[]
  reading: BookProgress | null
  listened: BookProgress | null
}) {
  const { t } = useTranslation()
  const lines = [
    ebook.length > 0
      ? {
          format: 'ebook' as const,
          facts: [ebook[0].fileFormat.toUpperCase(), formatSize(ebook[0].sizeBytes)],
          progress: reading,
        }
      : null,
    audiobook.length > 0
      ? {
          format: 'audiobook' as const,
          facts: [
            [...new Set(audiobook.map((file) => file.fileFormat.toUpperCase()))].join('/'),
            formatSize(audiobook.reduce((total, file) => total + file.sizeBytes, 0)),
            audiobook.length > 1 ? t('bookPartCount', { count: audiobook.length }) : null,
          ],
          progress: listened,
        }
      : null,
  ].filter((line) => line !== null)
  if (lines.length === 0) return null
  return (
    <ul className="mt-4 grid gap-1.5 text-[13px] text-ink-3 tabular-nums">
      {lines.map((line) => (
        <li key={line.format} className="flex min-w-0 items-center gap-2">
          {line.format === 'ebook' ? (
            <BookOpen className="size-3.5 shrink-0 text-ready" strokeWidth={2} aria-hidden="true" />
          ) : (
            <Headphones className="size-3.5 shrink-0 text-ready" strokeWidth={2} aria-hidden="true" />
          )}
          <span className="font-semibold text-ink-2">{t(line.format)}</span>
          <span className="truncate">{line.facts.filter(Boolean).join(' · ')}</span>
          {line.progress ? (
            <>
              <span className="h-1 w-16 shrink-0 overflow-hidden rounded-sm bg-glass">
                <span
                  className="block h-full rounded-sm bg-brand"
                  style={{ width: `${line.progress.fraction * 100}%` }}
                />
              </span>
              <span className="shrink-0">
                {t(line.format === 'audiobook' ? 'bookListenedPercent' : 'bookReadPercent', {
                  percent: Math.round(line.progress.fraction * 100),
                })}
              </span>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

function BookActions({
  book,
  held,
  ebook,
  audiobook,
  request,
  reading,
  listened,
}: {
  book: BookDetails
  held: LibraryBookDetails | null
  ebook: LibraryBookFile[]
  audiobook: LibraryBookFile[]
  request: RequestSummary | null
  reading: boolean
  listened: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [searching, setSearching] = useState<'ebook' | 'audiobook' | null>(null)
  const player = useMusicPlayer()
  const { isAdmin } = useAuth()
  const { requestItem, pending, refusalFor } = useRequestComposer()
  const inner = useAudiobookFileChapters(held?.files ?? [])
  const playAudiobook = usePlayAudiobook(held, inner.data ?? [])
  const listening = player.book?.session.bookKey === book.mediaKey

  function copy(url: string) {
    void navigator.clipboard.writeText(url).then(
      () => toast.success(t('bookLinkCopied')),
      () => toast.error(t('bookLinkCopyFailed')),
    )
  }

  const read =
    ebook.length > 0 ? (
      <SplitAction
        tone="brand"
        label={reading ? t('bookContinueReading') : t('bookStartReading')}
        menuLabel={t('bookMoreWays')}
        icon={<BookOpen className="size-5 shrink-0" aria-hidden="true" />}
        onClick={() => navigate(readerPath(book.mediaKey))}
      >
        <DropdownMenuItem
          className={menuItemClassName}
          onClick={() => navigate(readerPath(book.mediaKey, ebook[0].id))}
        >
          <BookOpen strokeWidth={1.8} />
          <span className="flex-1">{t('bookReadInBrowser')}</span>
          <span className="text-[12px] text-ink-3">{t('bookDefault')}</span>
        </DropdownMenuItem>
        {ebook.map((file) => (
          <DropdownMenuItem
            key={file.id}
            className={menuItemClassName}
            onClick={() => window.location.assign(file.downloadUrl)}
          >
            <Download strokeWidth={1.8} />
            <span className="flex-1">{t('bookDownloadFormat', { format: file.fileFormat.toUpperCase() })}</span>
            <span className="text-[12px] text-ink-3 tabular-nums">{formatSize(file.sizeBytes)}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem className={menuItemClassName} onClick={() => copy(ebook[0].downloadUrl)}>
          <Copy strokeWidth={1.8} />
          {t('bookCopyDownloadLink')}
        </DropdownMenuItem>
      </SplitAction>
    ) : null
  const listen =
    audiobook.length > 0 ? (
      <SplitAction
        tone={read ? 'quiet' : 'brand'}
        label={listened || listening ? t('bookContinueListening') : t('bookStartListening')}
        menuLabel={t('bookMoreWaysListen')}
        icon={<Headphones className="size-5 shrink-0" aria-hidden="true" />}
        onClick={() => {
          if (!listening) playAudiobook()
          else if (!player.playing) player.toggle()
        }}
      >
        <DropdownMenuItem className={menuItemClassName} onClick={() => playAudiobook()}>
          <Headphones strokeWidth={1.8} />
          <span className="flex-1">{t('bookListenInBrowser')}</span>
          <span className="text-[12px] text-ink-3">{t('bookDefault')}</span>
        </DropdownMenuItem>
        {audiobook.length === 1 ? (
          <DropdownMenuItem
            className={menuItemClassName}
            onClick={() => window.location.assign(audiobook[0].downloadUrl)}
          >
            <Download strokeWidth={1.8} />
            <span className="flex-1">{t('bookDownloadFormat', { format: audiobook[0].fileFormat.toUpperCase() })}</span>
            <span className="text-[12px] text-ink-3 tabular-nums">{formatSize(audiobook[0].sizeBytes)}</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem className={menuItemClassName} onClick={() => copy(audiobook[0].contentUrl)}>
          <Copy strokeWidth={1.8} />
          {t('bookCopyStreamLink')}
        </DropdownMenuItem>
      </SplitAction>
    ) : null

  let get: ReactNode = null
  if (!read && !listen) {
    get = request ? (
      <RequestState request={request} />
    ) : (
      <button
        type="button"
        disabled={pending}
        onClick={() => requestItem({ mediaKey: book.mediaKey, kind: 'book', title: book.title }, { inline: true })}
        className={cn(primaryClassName, brandClassName, 'disabled:opacity-70')}
      >
        <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
        {t('titleGet')}
      </button>
    )
  }

  return (
    <>
      {searching ? (
        <ReleaseSearchRunDialog
          context={getBookReleaseSearchContext(book, searching)}
          onClose={() => setSearching(null)}
        />
      ) : null}
      <div className="relative mt-6 flex flex-wrap items-start gap-3">
        {read}
        {listen}
        {get}
        <SaveMarkMenu
          item={{
            mediaKey: book.mediaKey,
            kind: 'book',
            readingPreview: { title: book.title, coverUrl: book.coverUrl },
          }}
          trigger={(mark) => (
            <ActionSibling label={saveMarkLabel(mark, t, 'book')} pressed={mark !== 'none'}>
              <SaveMarkIcon status={mark} className="size-[22px]" />
            </ActionSibling>
          )}
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <ActionSibling label={t('more')}>
                <Ellipsis className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
              </ActionSibling>
            }
          />
          <DropdownMenuContent align="end" sideOffset={8} className="w-64 rounded-xl p-1.5">
            {held ? (
              <DropdownMenuItem
                className={menuItemClassName}
                disabled={pending || Boolean(request)}
                onClick={() =>
                  requestItem({ mediaKey: book.mediaKey, kind: 'book', title: book.title }, { inline: true })
                }
              >
                <Download strokeWidth={1.8} />
                {t('bookGetAnotherCopy')}
              </DropdownMenuItem>
            ) : null}
            {book.source ? (
              <DropdownMenuItem className={menuItemClassName} onClick={() => openExternal(book.source?.url ?? '')}>
                <ExternalLink strokeWidth={1.8} />
                {t(book.source.provider === 'doubanbook' ? 'bookOpenDouban' : 'bookOpenOpenLibrary')}
              </DropdownMenuItem>
            ) : null}
            {isAdmin ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="px-2.5 pt-2 text-[12px] text-ink-3">
                    {t('navGroupAdmin')}
                  </DropdownMenuLabel>
                  {(['ebook', 'audiobook'] as const).map((target) => (
                    <DropdownMenuItem key={target} className={menuItemClassName} onClick={() => setSearching(target)}>
                      <Search strokeWidth={1.8} />
                      {`${t('searchReleases')} · ${t(target)}`}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <RequestRefusal message={refusalFor({ mediaKey: book.mediaKey })} className="mt-3" />
    </>
  )
}

function SplitAction({
  tone,
  label,
  menuLabel,
  icon,
  onClick,
  children,
}: {
  tone: 'brand' | 'quiet'
  label: string
  menuLabel: string
  icon: ReactNode
  onClick: () => void
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0">
      <button
        type="button"
        onClick={onClick}
        className={cn(primaryClassName, tone === 'brand' ? brandClassName : quietClassName, 'rounded-r-none')}
      >
        {icon}
        <span className="min-w-0 truncate">{label}</span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={menuLabel}
          title={menuLabel}
          className={cn(
            'grid h-[52px] w-11 shrink-0 place-items-center rounded-r-xl border-l focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2',
            tone === 'brand'
              ? 'border-[color-mix(in_srgb,var(--brand-ink)_20%,transparent)] bg-brand text-brand-ink hover:brightness-105'
              : cn(quietClassName, 'border-line'),
          )}
        >
          <ChevronDown className="size-5" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={8} className="w-72 rounded-xl p-1.5">
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function RequestState({ request }: { request: RequestSummary }) {
  const { t } = useTranslation()
  if (request.stage === 'downloading' || isRequestDownloadActive(request)) {
    const progress = requestProgress(request)
    return (
      <span className={cn(primaryClassName, quietClassName)}>
        <Download className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
        <span className="truncate tabular-nums">
          {progress === null ? t('titleArriving') : `${t('titleArriving')} · ${progress}%`}
        </span>
      </span>
    )
  }
  if (request.stage === 'pending') {
    return (
      <span title={t('titleAwaitingApprovalHint')} className={cn(primaryClassName, quietClassName)}>
        <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
        {t('titleAwaitingApproval')}
      </span>
    )
  }
  return (
    <span title={t('titleAwaitingReleaseHint')} className={cn(primaryClassName, quietClassName)}>
      <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
      {request.stage === 'completed' || request.stage === 'filing' ? t('bookFiling') : t('titleAwaitingRelease')}
    </span>
  )
}

function ChapterList({ details }: { details: LibraryBookDetails }) {
  const { t } = useTranslation()
  const player = useMusicPlayer()
  const inner = useAudiobookFileChapters(details.files)
  const playAudiobook = usePlayAudiobook(details, inner.data ?? [])
  const parts = audiobookParts(details.files)
  const chapters = audiobookChapters(parts, inner.data ?? [])
  const loaded = player.book?.session.bookKey === details.book.mediaKey ? player.book : null
  const saved = details.book.progress.find((item) => item.format === 'audiobook')
  const savedPart = saved ? parts.findIndex((part) => part.id === saved.fileId) : -1
  const current = loaded
    ? loaded.chapter
    : savedPart >= 0
      ? lastChapterBefore(chapters, savedPart, Number(saved?.location) || 0)
      : -1
  return (
    <section aria-label={t('bookChapters')} className="px-4 pb-8 sm:px-[56px]">
      <h2 className="mb-2.5 font-bold text-[20px] text-ink">{t('bookChapters')}</h2>
      <ol>
        {chapters.map((chapter, index) => {
          const next = chapters[index + 1]
          const minutes = next && next.part === chapter.part ? Math.round((next.start - chapter.start) / 60) : null
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: chapters may share a title; their order is their identity
            <li key={index}>
              <button
                type="button"
                onClick={() => playAudiobook(index)}
                aria-current={index === current ? 'true' : undefined}
                className={cn(
                  'grid h-12 w-full grid-cols-[48px_minmax(0,1fr)_80px] items-center gap-3 rounded-[10px] px-3 text-left text-[15px] text-ink hover:bg-glass',
                  current > index && 'text-ink-3',
                  index === current && 'font-bold',
                )}
              >
                <span className="grid place-items-center text-[14px] text-ink-3 tabular-nums">
                  {index === current ? <Play className="size-4 fill-current text-ink" aria-hidden="true" /> : index + 1}
                </span>
                <span className="truncate">{chapter.title}</span>
                <span className="text-right text-[14px] text-ink-3 tabular-nums">
                  {minutes ? t('bookMinutes', { count: minutes }) : ''}
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function lastChapterBefore(chapters: ReturnType<typeof audiobookChapters>, part: number, seconds: number): number {
  let found = 0
  chapters.forEach((chapter, index) => {
    if (chapter.part < part || (chapter.part === part && chapter.start <= seconds)) found = index
  })
  return found
}

function MoreByAuthor({ author, authorId, current }: { author: string; authorId: string; current: string }) {
  const { t } = useTranslation()
  const works = useBookAuthorWorks(authorId, 12, true)
  const items = (works.data?.pages[0]?.results ?? []).filter((item) => item.mediaKey !== current)
  if (items.length === 0) return null
  return (
    <section aria-label={t('bookMoreBy', { author })} className="pb-12">
      <h2 className="px-4 font-bold text-[20px] text-ink sm:px-[56px]">
        <Link to={authorPath(authorId)} className="hover:underline">
          {t('bookMoreBy', { author })}
        </Link>
      </h2>
      <div className="grid grid-cols-3 gap-x-2.5 gap-y-[18px] px-4 pt-3 sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))] sm:gap-x-[18px] sm:px-[56px]">
        {items.slice(0, 8).map((item) => (
          <BookPoster
            key={item.mediaKey}
            to={bookPath(item.mediaKey)}
            mediaKey={item.mediaKey}
            title={item.title}
            author={item.authors[0] ?? author}
            coverUrl={item.coverUrl}
            sub={item.held ? t('bookInLibrary') : item.firstPublishYear ? String(item.firstPublishYear) : null}
          />
        ))}
      </div>
    </section>
  )
}

function BookSkeleton() {
  return (
    <div className="relative">
      <TopBar />
      <div className="grid grid-cols-1 items-end gap-6 px-4 pt-[calc(5rem+var(--safe-top))] pb-6 sm:grid-cols-[200px_1fr] sm:gap-10 sm:px-[56px] sm:pt-[calc(100px+var(--safe-top))] lg:grid-cols-[260px_1fr]">
        <Skeleton className="mx-auto aspect-[2/3] w-[180px] rounded-lg bg-glass sm:mx-0 sm:w-[200px] lg:w-[260px]" />
        <div>
          <Skeleton className="h-12 w-2/3 bg-glass" />
          <Skeleton className="mt-4 h-5 w-1/3 bg-glass" />
          <Skeleton className="mt-6 h-[52px] w-56 rounded-xl bg-glass" />
        </div>
      </div>
    </div>
  )
}
