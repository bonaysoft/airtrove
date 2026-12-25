import { bookKeyFromAddress, legacyBookKey } from '@shared/book-address'
import { isCanonicalAirMetaId } from '@shared/media-key'
import { ArrowLeft, Download } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, Navigate, useLocation, useParams, useSearchParams } from 'react-router'
import { bookPath, readerPath } from '@/features/books/book-format'
import { FOLIATE_FORMATS, FoliateReader, type ReaderPlace } from '@/features/books/reader/foliate-reader'
import { PdfReader } from '@/features/books/reader/pdf-reader'
import { EmptyList } from '@/features/title/films-chrome'
import { useLibraryBook, useSaveBookProgress } from '@/shared/lib/hooks/use-book-queries'
import { useBookDetails } from '@/shared/lib/hooks/use-resource-queries'
import { Skeleton } from '@/shared/ui/skeleton'

const SAVE_AFTER_MS = 1_500

export function BookReaderPage() {
  const { key: address = '' } = useParams()
  const key = bookKeyFromAddress(address)
  const legacy = isCanonicalAirMetaId(address) ? null : (key ?? legacyBookKey(address))
  if (legacy) return <LegacyReaderRedirect legacyKey={legacy} />
  return <BookReader key={key ?? ''} mediaKey={key ?? ''} />
}

function LegacyReaderRedirect({ legacyKey }: { legacyKey: string }) {
  const { t } = useTranslation()
  const { search } = useLocation()
  const details = useBookDetails(legacyKey)
  if (details.data?.mediaKey === legacyKey) return <BookReader key={legacyKey} mediaKey={legacyKey} />
  if (details.data) return <Navigate to={`${readerPath(details.data.mediaKey)}${search}`} replace />
  if (details.isPending) return <Skeleton className="fixed inset-0" />
  return <EmptyList>{t('mediaNotFound')}</EmptyList>
}

function BookReader({ mediaKey: key }: { mediaKey: string }) {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const library = useLibraryBook(key)
  const details = library.data ?? null
  const ebooks = details?.files.filter((file) => file.format === 'ebook') ?? []
  const progress = details?.book.progress.find((item) => item.format === 'ebook') ?? null
  const wanted = params.get('file') ?? progress?.fileId ?? null
  const file =
    ebooks.find((item) => item.id === wanted) ??
    ebooks.find((item) => item.fileFormat === 'epub') ??
    ebooks.find((item) => FOLIATE_FORMATS.has(item.fileFormat)) ??
    ebooks.find((item) => item.fileFormat === 'pdf') ??
    ebooks[0] ??
    null
  const save = useSaveBookProgress(key, 'ebook')
  const saveProgress = save.mutate
  const [place, setPlace] = useState<ReaderPlace | null>(null)
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)

  const pending = useRef<ReaderPlace | null>(null)
  const flush = useCallback(() => {
    const next = pending.current
    if (!next || !file) return
    pending.current = null
    saveProgress({ fileId: file.id, ...next })
  }, [file, saveProgress])
  useEffect(() => {
    if (!place) return
    pending.current = place
    const timer = window.setTimeout(flush, SAVE_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [place, flush])
  useEffect(() => () => flush(), [flush])

  const start = progress && file && progress.fileId === file.id ? progress : null
  const title = details?.book.title ?? ''

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ground pt-(--safe-top) pr-(--safe-right) pb-(--safe-bottom) pl-(--safe-left) text-ink">
      <header className="flex h-14 shrink-0 items-center gap-3 border-line border-b px-3 sm:px-5">
        <Link
          to={bookPath(key)}
          aria-label={t('back')}
          className="grid size-9 shrink-0 place-items-center rounded-full text-ink-2 hover:bg-glass hover:text-ink"
        >
          <ArrowLeft className="size-[18px]" strokeWidth={1.8} />
        </Link>
        <div className="min-w-0 flex-1">
          <b className="block truncate font-semibold text-[15px]">{title}</b>
          {place?.chapter ? <small className="block truncate text-[12px] text-ink-3">{place.chapter}</small> : null}
        </div>
        {place ? (
          <span className="shrink-0 text-[13px] text-ink-3 tabular-nums" data-testid="reader-percent">
            {Math.round(place.fraction * 100)}%
          </span>
        ) : null}
        <div ref={setToolbar} className="flex shrink-0 items-center gap-0.5" />
        {file ? (
          <a
            href={file.downloadUrl}
            aria-label={t('bookDownloadFormat', { format: file.fileFormat.toUpperCase() })}
            title={t('bookDownloadFormat', { format: file.fileFormat.toUpperCase() })}
            className="grid size-9 shrink-0 place-items-center rounded-[9px] text-ink-2 hover:bg-glass hover:text-ink"
          >
            <Download className="size-[18px]" />
          </a>
        ) : null}
      </header>
      <div className="relative min-h-0 flex-1">
        {library.isPending ? <Skeleton className="absolute inset-8 rounded-xl bg-glass" /> : null}
        {library.data === null || (details && !file) ? <EmptyList>{t('bookNoEbook')}</EmptyList> : null}
        {file && FOLIATE_FORMATS.has(file.fileFormat) ? (
          <FoliateReader key={file.id} file={file} start={start} onPlace={setPlace} toolbar={toolbar} />
        ) : file?.fileFormat === 'pdf' ? (
          <PdfReader key={file.id} file={file} start={start} onPlace={setPlace} toolbar={toolbar} />
        ) : file ? (
          <EmptyList
            action={
              <a href={file.downloadUrl} className="font-semibold text-[14px] text-ink underline">
                {t('bookDownloadFormat', { format: file.fileFormat.toUpperCase() })}
              </a>
            }
          >
            {t('bookCannotReadFormat', { format: file.fileFormat.toUpperCase() })}
          </EmptyList>
        ) : null}
      </div>
    </div>
  )
}
