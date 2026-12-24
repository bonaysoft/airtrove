import { BookOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { authorPath } from '@/features/books/book-format'
import { KindHeader } from '@/features/title/films-chrome'
import { CardSaveMark } from '@/features/title/save-mark'
import type { BookPreview } from '@/shared/lib/media-preview'
import { cn } from '@/shared/lib/utils'

export type BooksTab = 'library' | 'discover' | 'saved'

export const booksTabPaths: Record<BooksTab, string> = {
  library: '/books',
  discover: '/books/discover',
  saved: '/books/saved',
}

export function BooksHeader({ tab }: { tab: BooksTab }) {
  const { t } = useTranslation()
  const tabs: Array<[BooksTab, string]> = [
    ['library', t('filmsTabLibrary')],
    ['discover', t('filmsTabDiscover')],
    ['saved', t('filmsTabSaved')],
  ]
  return (
    <KindHeader
      title={t('navBooks')}
      tabs={tabs.map(([key, label]) => ({ to: booksTabPaths[key], label, current: key === tab }))}
    />
  )
}

export function BookCover({ url, className }: { url: string | null; className?: string }) {
  if (!url) {
    return (
      <span className={cn('grid place-items-center bg-ground-raise text-ink-3', className)}>
        <BookOpen className="size-1/4" strokeWidth={1.5} aria-hidden="true" />
      </span>
    )
  }
  return (
    <img
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      className={cn('object-cover', className)}
      onError={(event) => {
        event.currentTarget.style.visibility = 'hidden'
      }}
    />
  )
}

export function BookPoster({
  to,
  mediaKey,
  title,
  author,
  coverUrl,
  sub,
  subTone,
  authorId,
}: {
  to: string
  mediaKey: string
  authorId?: string | null
  title: string
  author?: string | null
  coverUrl: string | null
  sub?: string | null
  subTone?: 'ready' | 'in-flight'
}) {
  const { t } = useTranslation()
  const input = { mediaKey, kind: 'book' as const, readingPreview: { title, coverUrl } }
  const linked = author && authorId ? { name: author, id: authorId } : null
  return (
    <div className="group/card group/poster relative min-w-0">
      <Link
        to={to}
        state={{ book: { mediaKey, title, author: author ?? null, coverUrl } satisfies BookPreview }}
        className="block focus-visible:outline-none"
      >
        <div className="relative aspect-[2/3] overflow-hidden rounded-[10px] bg-ground-raise shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)] transition-transform duration-300 ease-out-quint group-hover/poster:-translate-y-1 group-has-[a:focus-visible]/poster:outline-2 group-has-[a:focus-visible]/poster:outline-brand">
          <BookCover url={coverUrl} className="size-full" />
        </div>
        <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{title}</b>
        {linked ? null : (
          <>
            {author === undefined ? null : (
              <span className="mt-0.5 block truncate text-[13px] text-ink-3">{author ?? t('unknown')}</span>
            )}
            {sub ? (
              <span
                className={cn(
                  'mt-px block truncate text-[13px] text-ink-3 tabular-nums',
                  subTone === 'ready' && 'text-ready',
                  subTone === 'in-flight' && 'text-in-flight',
                )}
              >
                {sub}
              </span>
            ) : null}
          </>
        )}
      </Link>
      {linked ? (
        <>
          <Link
            to={authorPath(linked.id)}
            className="mt-0.5 block max-w-full truncate text-[13px] text-ink-3 hover:text-ink hover:underline"
          >
            {linked.name}
          </Link>
          {sub ? (
            <span
              className={cn(
                'mt-px block truncate text-[13px] text-ink-3 tabular-nums',
                subTone === 'ready' && 'text-ready',
                subTone === 'in-flight' && 'text-in-flight',
              )}
            >
              {sub}
            </span>
          ) : null}
        </>
      ) : null}
      <CardSaveMark item={input} />
    </div>
  )
}
