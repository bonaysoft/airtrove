import { List, Search } from 'lucide-react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { EmptyList } from '@/features/title/films-chrome'
import { Skeleton } from '@/shared/ui/skeleton'
import type { ReaderProps } from './foliate-reader'
import { PageButton, ReaderIconButton } from './reader-chrome'
import { type ContentsItem, ReaderContents } from './reader-contents'
import { ReaderSearch, type SearchEvent } from './reader-search'

export function pageOf(location: string | null | undefined): number {
  const match = location?.match(/^page:(\d+)$/)
  return match ? Math.max(1, Number(match[1])) : 1
}

type OutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number]

async function outlineOf(doc: PDFDocumentProxy): Promise<ContentsItem[]> {
  const nodes = (await doc.getOutline()) ?? []
  async function pageFor(node: OutlineNode): Promise<number | null> {
    try {
      const dest = typeof node.dest === 'string' ? await doc.getDestination(node.dest) : node.dest
      const ref = dest?.[0]
      if (ref == null) return null
      return typeof ref === 'number' ? ref + 1 : (await doc.getPageIndex(ref)) + 1
    } catch {
      return null
    }
  }
  async function walk(items: OutlineNode[]): Promise<ContentsItem[]> {
    const rows = await Promise.all(
      items.map(async (node) => {
        const [page, subitems] = await Promise.all([pageFor(node), walk(node.items ?? [])])
        return page ? { label: node.title, href: `page:${page}`, subitems } : null
      }),
    )
    return rows.filter((row): row is NonNullable<typeof row> => row !== null)
  }
  return walk(nodes)
}

function flatten(items: ContentsItem[]): ContentsItem[] {
  return items.flatMap((item) => [item, ...flatten(item.subitems ?? [])])
}

const CONTEXT = 40

async function* searchPdf(doc: PDFDocumentProxy, query: string, pageLabel: (page: number) => string) {
  const needle = query.toLocaleLowerCase()
  for (let page = 1; page <= doc.numPages; page += 1) {
    const content = await (await doc.getPage(page)).getTextContent()
    const text = content.items
      .map((item) => ('str' in item ? item.str + (item.hasEOL ? ' ' : '') : ''))
      .join('')
      .replace(/\s+/g, ' ')
    const haystack = text.toLocaleLowerCase()
    const matches = []
    for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) {
      const pre = text.slice(Math.max(0, at - CONTEXT), at)
      const post = text.slice(at + needle.length, at + needle.length + CONTEXT)
      matches.push({
        target: `page:${page}`,
        excerpt: {
          pre: `${at > CONTEXT ? '…' : ''}${pre}`,
          match: text.slice(at, at + needle.length),
          post: `${post}${at + needle.length + CONTEXT < text.length ? '…' : ''}`,
        },
      })
    }
    yield { progress: page / doc.numPages } satisfies SearchEvent
    if (matches.length > 0) yield { label: pageLabel(page), matches } satisfies SearchEvent
  }
}

export function PdfReader({ file, start, onPlace, toolbar }: ReaderProps) {
  const { t } = useTranslation()
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const frame = useRef<HTMLDivElement | null>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [page, setPage] = useState(() => pageOf(start?.location))
  const [outline, setOutline] = useState<ContentsItem[]>([])
  const [panel, setPanel] = useState<'contents' | 'search' | null>(null)
  const report = useRef(onPlace)
  report.current = onPlace

  useEffect(() => {
    let cancelled = false
    let destroy: (() => void) | null = null
    async function open() {
      const pdfjs = await import('pdfjs-dist')
      const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default
      const task = pdfjs.getDocument({ url: file.contentUrl, withCredentials: true })
      destroy = () => void task.destroy()
      const loaded = await task.promise
      if (cancelled) return
      setDoc(loaded)
      const rows = await outlineOf(loaded).catch(() => [])
      if (!cancelled) setOutline(rows)
    }
    open().catch(() => {
      if (!cancelled) setState('failed')
    })
    return () => {
      cancelled = true
      destroy?.()
    }
  }, [file.contentUrl])

  const sections = useMemo(() => flatten(outline), [outline])
  const chapter = useMemo(() => {
    let here: ContentsItem | null = null
    for (const item of sections) if (pageOf(item.href) <= page && pageOf(item.href) >= pageOf(here?.href)) here = item
    return here
  }, [sections, page])
  const chapterLabel = useRef<string | null>(null)
  chapterLabel.current = chapter?.label ?? null

  useEffect(() => {
    if (!doc) return
    const target = Math.min(Math.max(1, page), doc.numPages)
    let cancelled = false
    let cancelRender: (() => void) | null = null
    async function render() {
      const element = canvas.current
      const box = frame.current
      if (!element || !box) return
      const pdfPage = await doc?.getPage(target)
      if (!pdfPage || cancelled) return
      const base = pdfPage.getViewport({ scale: 1 })
      const scale = Math.min(box.clientWidth / base.width, box.clientHeight / base.height)
      const viewport = pdfPage.getViewport({ scale })
      const ratio = window.devicePixelRatio || 1
      element.width = Math.floor(viewport.width * ratio)
      element.height = Math.floor(viewport.height * ratio)
      element.style.width = `${Math.floor(viewport.width)}px`
      element.style.height = `${Math.floor(viewport.height)}px`
      const task = pdfPage.render({
        canvas: element,
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      })
      cancelRender = () => task.cancel()
      await task.promise
      if (cancelled) return
      setState('ready')
      report.current({
        location: `page:${target}`,
        fraction: doc ? target / doc.numPages : 0,
        chapter: chapterLabel.current ?? t('bookPageOf', { page: target, count: doc?.numPages ?? 0 }),
      })
    }
    render().catch(() => undefined)
    return () => {
      cancelled = true
      cancelRender?.()
    }
  }, [doc, page, t])

  const turn = useCallback(
    (delta: number) => setPage((current) => Math.min(Math.max(1, current + delta), doc?.numPages ?? current)),
    [doc],
  )
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('input, textarea, [role="dialog"]')) return
      if (event.key === 'ArrowRight' || event.key === 'PageDown') turn(1)
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') turn(-1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [turn])

  const goTo = useCallback((target: string) => {
    setPanel(null)
    setPage(pageOf(target))
  }, [])

  const controls = (
    <>
      <ReaderIconButton
        label={t('bookContents')}
        pressed={panel === 'contents'}
        disabled={!doc}
        onClick={() => setPanel('contents')}
      >
        <List className="size-[19px]" />
      </ReaderIconButton>
      <ReaderIconButton
        label={t('bookSearch')}
        pressed={panel === 'search'}
        disabled={!doc}
        onClick={() => setPanel('search')}
      >
        <Search className="size-[18px]" />
      </ReaderIconButton>
    </>
  )

  return (
    <>
      {toolbar ? createPortal(controls, toolbar) : null}
      <div ref={frame} className="absolute inset-x-12 top-4 bottom-14 grid place-items-center sm:inset-x-20">
        <canvas ref={canvas} data-testid="pdf-page" className="rounded shadow-[0_12px_40px_var(--shadow)]" />
      </div>
      {state === 'loading' ? <Skeleton className="absolute inset-8 rounded-xl bg-glass" /> : null}
      {state === 'failed' ? <EmptyList>{t('bookReaderFailed')}</EmptyList> : null}
      <PageButton side="prev" label={t('bookPreviousPage')} onClick={() => turn(-1)} />
      <PageButton side="next" label={t('bookNextPage')} onClick={() => turn(1)} />
      {doc ? (
        <div className="absolute inset-x-4 bottom-4 flex items-center gap-3 sm:inset-x-20">
          <input
            type="range"
            aria-label={t('bookProgress')}
            min={1}
            max={doc.numPages}
            step={1}
            value={page}
            onChange={(event) => setPage(Number(event.target.value))}
            style={{ ['--share' as string]: `${doc.numPages > 1 ? ((page - 1) / (doc.numPages - 1)) * 100 : 100}%` }}
            className="music-range h-1 flex-1"
          />
          <span className="shrink-0 text-[12px] text-ink-3 tabular-nums" data-testid="pdf-page-number">
            {t('bookPageOf', { page, count: doc.numPages })}
          </span>
        </div>
      ) : null}
      <ReaderContents
        open={panel === 'contents'}
        onOpenChange={(open) => setPanel(open ? 'contents' : null)}
        toc={outline}
        current={chapter?.href ?? null}
        onPick={goTo}
      />
      <ReaderSearch
        open={panel === 'search'}
        onOpenChange={(open) => setPanel(open ? 'search' : null)}
        search={
          doc ? (query) => searchPdf(doc, query, (at) => t('bookPageOf', { page: at, count: doc.numPages })) : null
        }
        onPick={goTo}
      />
    </>
  )
}
