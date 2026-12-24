import type { BookProgress, LibraryBookFile } from '@shared/types/library'
import type { BookAnnotation, BookAnnotationColor } from '@shared/types/shelf'
import type { FoliateFootnoteRender } from 'foliate-js/footnotes.js'
import type {
  FoliateDrawDetail,
  FoliateLocation,
  FoliateSearchEvent,
  FoliateShowAnnotationDetail,
  FoliateTocItem,
  FoliateView,
} from 'foliate-js/view.js'
import { Headphones, Highlighter, List, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { EmptyList } from '@/features/title/films-chrome'
import { useBookAnnotations } from '@/shared/lib/hooks/use-book-queries'
import { cn } from '@/shared/lib/utils'
import { Skeleton } from '@/shared/ui/skeleton'
import { bookStyles, keepBookScriptsOut } from './book-content'
import { ReadAloud, type ReadAloudState, speechOf } from './read-aloud'
import { PageButton, ReaderIconButton } from './reader-chrome'
import { ReaderContents } from './reader-contents'
import { ReaderFootnote } from './reader-footnote'
import {
  anchorOf,
  HIGHLIGHT_COLORS,
  HighlightMenu,
  highlightPaint,
  type MenuAnchor,
  NoteDialog,
  ReaderHighlights,
} from './reader-highlights'
import { type ReaderPrefs, useReaderPrefs } from './reader-prefs'
import { ReaderReadAloud } from './reader-read-aloud'
import { ReaderSearch, type SearchEvent } from './reader-search'
import { ReaderSettings } from './reader-settings'

export interface ReaderPlace {
  location: string
  fraction: number
  chapter: string | null
}

export interface ReaderProps {
  file: LibraryBookFile
  start: BookProgress | null
  onPlace: (place: ReaderPlace) => void
  toolbar: HTMLElement | null
}

async function* searchBook(view: FoliateView, query: string): AsyncGenerator<SearchEvent> {
  const color = getComputedStyle(document.documentElement).getPropertyValue('--brand').trim()
  const matches = view.search({ query, drawOptions: { color, width: 2, radius: 3, padding: 2 } })
  for await (const found of matches as AsyncGenerator<FoliateSearchEvent>) {
    if (found === 'done') return
    if ('progress' in found) yield { progress: found.progress }
    else if ('subitems' in found) {
      yield {
        label: found.label,
        matches: found.subitems.map((match) => ({ target: match.cfi, excerpt: match.excerpt })),
      }
    }
  }
}

function fileNameOf(file: LibraryBookFile): string {
  const extension = `.${file.fileFormat}`
  return file.fileName.toLowerCase().endsWith(extension) ? file.fileName : `${file.fileName}${extension}`
}

function applyPrefs(view: FoliateView, prefs: ReaderPrefs) {
  if (view.isFixedLayout) return
  view.renderer.setAttribute('flow', prefs.flow)
  view.renderer.setAttribute('max-column-count', '2')
  view.renderer.setAttribute('gap', '7%')
  view.renderer.setStyles?.(bookStyles(prefs))
}

type MenuTarget =
  | { kind: 'selection'; cfi: string; quote: string; at: MenuAnchor }
  | { kind: 'highlight'; annotation: BookAnnotation; at: MenuAnchor }

type NoteTarget = { kind: 'selection'; cfi: string; quote: string } | { kind: 'highlight'; annotation: BookAnnotation }

export const FOLIATE_FORMATS = new Set(['epub', 'mobi', 'azw3', 'azw', 'fb2', 'fbz', 'cbz'])

export function FoliateReader({ file, start, onPlace, toolbar }: ReaderProps) {
  const { t } = useTranslation()
  const frame = useRef<HTMLDivElement | null>(null)
  const [view, setView] = useState<FoliateView | null>(null)
  const reader = useRef<FoliateView | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [prefs, updatePrefs] = useReaderPrefs()
  const [toc, setToc] = useState<FoliateTocItem[]>([])
  const [fixedLayout, setFixedLayout] = useState(false)
  const [sections, setSections] = useState<number[]>([])
  const [fraction, setFraction] = useState(0)
  const [chapterHref, setChapterHref] = useState<string | null>(null)
  const [panel, setPanel] = useState<'contents' | 'search' | 'highlights' | null>(null)
  const [note, setNote] = useState<FoliateView | null>(null)
  const [menu, setMenu] = useState<MenuTarget | null>(null)
  const [writing, setWriting] = useState<NoteTarget | null>(null)
  const highlights = useBookAnnotations(file.id)
  const annotationsNow = useRef<BookAnnotation[]>(highlights.annotations)
  annotationsNow.current = highlights.annotations
  const chapterNow = useRef<string | null>(null)
  const drawn = useRef(new Map<string, BookAnnotationColor>())
  const [speech] = useState(() => speechOf())
  const [voice, setVoice] = useState<ReadAloud | null>(null)
  const [voiceState, setVoiceState] = useState<ReadAloudState>('idle')
  const [compareCfi, setCompareCfi] = useState<((a: string, b: string) => number) | null>(null)
  const fileName = fileNameOf(file)
  const startCfi = useRef(start?.location ?? null)
  const report = useRef(onPlace)
  report.current = onPlace
  const prefsNow = useRef(prefs)
  prefsNow.current = prefs

  const onKey = useCallback((event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null
    if (target?.closest?.('input, textarea, [role="dialog"]')) return
    if (event.key === 'ArrowRight' || event.key === 'PageDown') void reader.current?.goRight()
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') void reader.current?.goLeft()
  }, [])

  useEffect(() => {
    let cancelled = false
    let opened: FoliateView | null = null
    async function open() {
      const element = frame.current
      if (!element) return
      const [{ makeBook }, { FootnoteHandler }, { Overlayer }, { compare }, response] = await Promise.all([
        import('foliate-js/view.js'),
        import('foliate-js/footnotes.js'),
        import('foliate-js/overlayer.js'),
        import('foliate-js/epubcfi.js'),
        fetch(file.contentUrl, { credentials: 'include' }),
      ])
      if (!response.ok) throw new Error(`Book ${response.status}`)
      setCompareCfi(() => compare)
      const data = await response.blob()
      if (cancelled) return
      const book = await makeBook(new File([data], fileName))
      if (cancelled) return
      keepBookScriptsOut(book)
      const created = document.createElement('foliate-view') as FoliateView
      opened = created
      created.className = 'block size-full'
      element.append(created)
      created.addEventListener('relocate', (event) => {
        const place = (event as CustomEvent<FoliateLocation>).detail
        setFraction(place.fraction ?? 0)
        setChapterHref(place.tocItem?.href ?? null)
        chapterNow.current = place.tocItem?.label?.trim() || null
        setMenu(null)
        report.current({
          location: place.cfi,
          fraction: place.fraction ?? 0,
          chapter: place.tocItem?.label?.trim() || null,
        })
      })
      created.addEventListener('load', (event) => {
        const { doc, index } = (event as CustomEvent<{ doc: Document; index: number }>).detail
        doc.addEventListener('keydown', onKey)
        const offer = () => {
          const selection = doc.getSelection()
          if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
          const quote = selection.toString().trim()
          if (!quote) return
          const range = selection.getRangeAt(0)
          setMenu({ kind: 'selection', cfi: created.getCFI(index, range), quote, at: anchorOf(range) })
        }
        doc.addEventListener('pointerdown', () => setMenu(null))
        doc.addEventListener('pointerup', () => setTimeout(offer))
        doc.addEventListener('keyup', (keyEvent) => {
          if (keyEvent.shiftKey) offer()
        })
      })
      created.addEventListener('draw-annotation', (event) => {
        const { draw, annotation } = (event as CustomEvent<FoliateDrawDetail>).detail
        const color = annotation.color as BookAnnotationColor
        draw(Overlayer.highlight, { color: highlightPaint(color in HIGHLIGHT_COLORS ? color : 'yellow') })
      })
      created.addEventListener('create-overlay', (event) => {
        const { index } = (event as CustomEvent<{ index: number }>).detail
        for (const annotation of annotationsNow.current) {
          if (created.resolveNavigation(annotation.location)?.index === index) {
            void created.addAnnotation({ value: annotation.location, color: annotation.color })
          }
        }
      })
      created.addEventListener('show-annotation', (event) => {
        const { value, range } = (event as CustomEvent<FoliateShowAnnotationDetail>).detail
        const annotation = annotationsNow.current.find((item) => item.location === value)
        if (annotation) setMenu({ kind: 'highlight', annotation, at: anchorOf(range) })
      })
      const footnotes = new FootnoteHandler()
      footnotes.addEventListener('before-render', (event) => {
        const { view: noteView } = (event as CustomEvent<FoliateFootnoteRender>).detail
        noteView.renderer.setAttribute('flow', 'scrolled')
        noteView.renderer.setAttribute('margin', '0px')
        noteView.renderer.setAttribute('gap', '0%')
        noteView.renderer.setStyles?.(bookStyles(prefsNow.current))
        noteView.className = 'block size-full'
        setNote(noteView)
      })
      created.addEventListener('link', (event) => {
        footnotes.handle(book, event)?.catch(() => setNote(null))
      })
      await created.open(book)
      if (cancelled) return
      reader.current = created
      applyPrefs(created, prefsNow.current)
      setToc(book.toc ?? [])
      setFixedLayout(created.isFixedLayout)
      setSections(created.getSectionFractions())
      const cfi = startCfi.current
      const saved = cfi && (created.resolveNavigation(cfi)?.index ?? -1) >= 0 ? cfi : null
      await created.init({ lastLocation: saved }).catch(() => created.init({ showTextStart: false }))
      if (cancelled) return
      setView(created)
      setState('ready')
    }
    open().catch(() => {
      if (!cancelled) setState('failed')
    })
    return () => {
      cancelled = true
      reader.current = null
      drawn.current = new Map()
      setView(null)
      opened?.close()
      opened?.remove()
    }
  }, [file.contentUrl, fileName, onKey])

  useEffect(() => {
    if (reader.current) applyPrefs(reader.current, prefs)
  }, [prefs])

  useEffect(() => {
    if (!view || !speech) return
    const controller = new ReadAloud(view, speech, setVoiceState)
    setVoice(controller)
    return () => {
      controller.stop()
      setVoice(null)
      setVoiceState('idle')
    }
  }, [view, speech])

  useEffect(() => voice?.setRate(prefs.speechRate), [voice, prefs.speechRate])

  useEffect(() => {
    if (!view) return
    const now = new Map(highlights.annotations.map((item) => [item.location, item.color]))
    for (const location of drawn.current.keys()) {
      if (!now.has(location)) void view.deleteAnnotation({ value: location })
    }
    for (const [location, color] of now) {
      if (drawn.current.get(location) !== color) void view.addAnnotation({ value: location, color })
    }
    drawn.current = now
  }, [view, highlights.annotations])

  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onKey])

  const goTo = useCallback((target: string) => {
    setPanel(null)
    void reader.current?.goTo(target)
  }, [])

  const failed = useCallback(() => toast.error(t('bookHighlightFailed')), [t])
  const closeMenu = useCallback(() => setMenu(null), [])
  const { create, update, remove } = highlights

  function pickColor(color: BookAnnotationColor) {
    if (!menu) return
    if (menu.kind === 'selection') {
      reader.current?.deselect()
      create({ location: menu.cfi, quote: menu.quote, color, chapter: chapterNow.current }).catch(failed)
    } else if (menu.annotation.color !== color) {
      update({ id: menu.annotation.id, patch: { color } }).catch(failed)
    }
    setMenu(null)
  }

  function writeNote() {
    if (!menu) return
    setWriting(menu.kind === 'selection' ? { kind: 'selection', cfi: menu.cfi, quote: menu.quote } : menu)
    setMenu(null)
  }

  async function saveNote(text: string) {
    if (!writing) return
    if (writing.kind === 'selection') {
      reader.current?.deselect()
      await create({
        location: writing.cfi,
        quote: writing.quote,
        color: 'yellow',
        note: text,
        chapter: chapterNow.current,
      })
    } else {
      await update({ id: writing.annotation.id, patch: { note: text.trim() ? text : null } })
    }
  }

  function copy() {
    if (menu?.kind === 'selection') void navigator.clipboard?.writeText(menu.quote).catch(() => undefined)
    reader.current?.deselect()
    setMenu(null)
  }

  function removeHighlight(annotation: BookAnnotation) {
    setMenu(null)
    remove(annotation.id).catch(failed)
  }

  const inBookOrder = useMemo(() => {
    const items = [...highlights.annotations]
    if (!compareCfi) return items
    return items.sort((a, b) => {
      try {
        return compareCfi(a.location, b.location)
      } catch {
        return 0
      }
    })
  }, [highlights.annotations, compareCfi])

  const controls = (
    <>
      <ReaderIconButton
        label={t('bookContents')}
        pressed={panel === 'contents'}
        disabled={!view}
        onClick={() => setPanel('contents')}
      >
        <List className="size-[19px]" />
      </ReaderIconButton>
      <ReaderIconButton
        label={t('bookSearch')}
        pressed={panel === 'search'}
        disabled={!view}
        onClick={() => setPanel('search')}
      >
        <Search className="size-[18px]" />
      </ReaderIconButton>
      {fixedLayout ? null : (
        <ReaderIconButton
          label={t('bookHighlights')}
          pressed={panel === 'highlights'}
          disabled={!view}
          onClick={() => setPanel('highlights')}
        >
          <Highlighter className="size-[18px]" />
        </ReaderIconButton>
      )}
      {fixedLayout || !speech ? null : (
        <ReaderIconButton
          label={t('bookReadAloud')}
          pressed={voiceState !== 'idle'}
          disabled={!voice}
          onClick={() => (voiceState === 'idle' ? void voice?.play() : voice?.stop())}
        >
          <Headphones className="size-[18px]" />
        </ReaderIconButton>
      )}
      {fixedLayout ? null : <ReaderSettings prefs={prefs} onChange={updatePrefs} />}
    </>
  )

  return (
    <>
      {toolbar ? createPortal(controls, toolbar) : null}
      <div
        ref={frame}
        data-testid="epub-view"
        className={cn(
          'absolute inset-x-12 top-4 bottom-16 sm:inset-x-20',
          prefs.flow === 'scrolled' && !fixedLayout && 'inset-x-4 sm:inset-x-[max(5rem,calc(50%-26rem))]',
        )}
      />
      {state === 'loading' ? <Skeleton className="absolute inset-8 rounded-xl bg-glass" /> : null}
      {state === 'failed' ? <EmptyList>{t('bookReaderFailed')}</EmptyList> : null}
      {prefs.flow === 'paginated' || fixedLayout ? (
        <>
          <PageButton side="prev" label={t('bookPreviousPage')} onClick={() => void reader.current?.goLeft()} />
          <PageButton side="next" label={t('bookNextPage')} onClick={() => void reader.current?.goRight()} />
        </>
      ) : null}
      {view ? (
        <div className="absolute inset-x-4 bottom-4 flex items-center gap-3 sm:inset-x-20">
          <input
            type="range"
            aria-label={t('bookProgress')}
            min={0}
            max={1}
            step={0.0005}
            value={fraction}
            list="reader-sections"
            onChange={(event) => {
              const next = Number(event.target.value)
              setFraction(next)
              void reader.current?.goToFraction(next)
            }}
            style={{ ['--share' as string]: `${fraction * 100}%` }}
            className="music-range h-1 flex-1"
          />
          <datalist id="reader-sections">
            {sections.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        </div>
      ) : null}
      <ReaderContents
        open={panel === 'contents'}
        onOpenChange={(open) => setPanel(open ? 'contents' : null)}
        toc={toc}
        current={chapterHref}
        onPick={goTo}
      />
      <ReaderSearch
        open={panel === 'search'}
        onOpenChange={(open) => setPanel(open ? 'search' : null)}
        search={view ? (query) => searchBook(view, query) : null}
        onClear={() => view?.clearSearch()}
        onPick={goTo}
      />
      {voice && voiceState !== 'idle' ? (
        <ReaderReadAloud
          state={voiceState}
          rate={prefs.speechRate}
          onPlay={() => void voice.play()}
          onPause={() => voice.pause()}
          onSkip={(direction) => void voice.skip(direction)}
          onRate={(speechRate) => updatePrefs({ speechRate })}
          onClose={() => voice.stop()}
        />
      ) : null}
      <ReaderFootnote note={note} onClose={() => setNote(null)} />
      <ReaderHighlights
        open={panel === 'highlights'}
        onOpenChange={(open) => setPanel(open ? 'highlights' : null)}
        annotations={inBookOrder}
        onPick={(annotation) => goTo(annotation.location)}
        onEdit={(annotation) => {
          setPanel(null)
          setWriting({ kind: 'highlight', annotation })
        }}
        onRemove={removeHighlight}
      />
      {menu ? (
        <HighlightMenu
          at={menu.at}
          color={menu.kind === 'highlight' ? menu.annotation.color : null}
          onColor={pickColor}
          onNote={writeNote}
          onCopy={copy}
          onRemove={menu.kind === 'highlight' ? () => removeHighlight(menu.annotation) : undefined}
          onClose={closeMenu}
        />
      ) : null}
      <NoteDialog
        quote={writing ? (writing.kind === 'selection' ? writing.quote : writing.annotation.quote) : null}
        note={writing?.kind === 'highlight' ? writing.annotation.note : null}
        onSave={saveNote}
        onClose={() => setWriting(null)}
      />
    </>
  )
}
