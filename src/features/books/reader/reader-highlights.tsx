import { BOOK_ANNOTATION_COLORS, type BookAnnotation, type BookAnnotationColor } from '@shared/types/shelf'
import { Copy, NotebookPen, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '@/shared/ui/sheet'
import { Textarea } from '@/shared/ui/textarea'

export const HIGHLIGHT_COLORS: Record<BookAnnotationColor, string> = {
  yellow: 'var(--highlight-yellow)',
  green: 'var(--highlight-green)',
  blue: 'var(--highlight-blue)',
  pink: 'var(--highlight-pink)',
  purple: 'var(--highlight-purple)',
}

export function highlightPaint(color: BookAnnotationColor): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--highlight-${color}`).trim() || 'currentColor'
}

export interface MenuAnchor {
  x: number
  top: number
  bottom: number
}

export function anchorOf(range: Range): MenuAnchor {
  const rect = range.getBoundingClientRect()
  const frame = range.startContainer.ownerDocument?.defaultView?.frameElement?.getBoundingClientRect()
  const left = frame?.left ?? 0
  const top = frame?.top ?? 0
  return { x: left + rect.left + rect.width / 2, top: top + rect.top, bottom: top + rect.bottom }
}

const MENU_WIDTH = 272
const MENU_HEIGHT = 44

interface HighlightMenuProps {
  at: MenuAnchor
  color: BookAnnotationColor | null
  onColor: (color: BookAnnotationColor) => void
  onNote: () => void
  onCopy: () => void
  onRemove?: () => void
  onClose: () => void
}

export function HighlightMenu({ at, color, onColor, onNote, onCopy, onRemove, onClose }: HighlightMenuProps) {
  const { t } = useTranslation()
  const menu = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    function onPointer(event: PointerEvent) {
      if (!menu.current?.contains(event.target as Node)) onClose()
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const above = at.top - MENU_HEIGHT - 10 > 8
  const left = Math.min(Math.max(8, at.x - MENU_WIDTH / 2), window.innerWidth - MENU_WIDTH - 8)
  const top = above ? at.top - MENU_HEIGHT - 10 : at.bottom + 10

  return (
    <div
      ref={menu}
      role="toolbar"
      aria-label={t('bookHighlights')}
      style={{ left, top, width: MENU_WIDTH, height: MENU_HEIGHT }}
      className="fixed z-50 flex items-center gap-1 rounded-xl border border-line bg-ground-raise px-2 shadow-[0_12px_40px_var(--shadow)]"
    >
      {BOOK_ANNOTATION_COLORS.map((value) => (
        <button
          key={value}
          type="button"
          aria-label={t('bookHighlightColor', { color: t(`bookColor_${value}`) })}
          aria-pressed={color === value}
          onClick={() => onColor(value)}
          className="grid size-8 place-items-center rounded-full hover:bg-glass"
        >
          <span
            className={cn(
              'size-[18px] rounded-full',
              color === value && 'ring-2 ring-ink ring-offset-2 ring-offset-ground-raise',
            )}
            style={{ background: HIGHLIGHT_COLORS[value] }}
          />
        </button>
      ))}
      <span className="mx-1 h-5 w-px bg-line" />
      <MenuIcon label={color ? t('bookEditNote') : t('bookAddNote')} onClick={onNote}>
        <NotebookPen className="size-4" />
      </MenuIcon>
      {onRemove ? (
        <MenuIcon label={t('bookRemoveHighlight')} onClick={onRemove}>
          <Trash2 className="size-4" />
        </MenuIcon>
      ) : (
        <MenuIcon label={t('bookCopyText')} onClick={onCopy}>
          <Copy className="size-4" />
        </MenuIcon>
      )}
    </div>
  )
}

function MenuIcon({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid size-8 place-items-center rounded-lg text-ink-2 hover:bg-glass hover:text-ink"
    >
      {children}
    </button>
  )
}

interface NoteDialogProps {
  quote: string | null
  note: string | null
  onSave: (note: string) => Promise<unknown>
  onClose: () => void
}

export function NoteDialog({ quote, note, onSave, onClose }: NoteDialogProps) {
  const { t } = useTranslation()
  const [text, setText] = useState(note ?? '')
  const [state, setState] = useState<'idle' | 'saving' | 'failed'>('idle')

  useEffect(() => {
    if (quote !== null) {
      setText(note ?? '')
      setState('idle')
    }
  }, [quote, note])

  async function save(event: FormEvent) {
    event.preventDefault()
    setState('saving')
    try {
      await onSave(text)
      onClose()
    } catch {
      setState('failed')
    }
  }

  return (
    <Dialog open={quote !== null} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="max-w-md gap-3 bg-ground-raise">
        <DialogTitle className="font-semibold text-[15px] text-ink">
          {note ? t('bookEditNote') : t('bookAddNote')}
        </DialogTitle>
        <blockquote className="line-clamp-4 border-line border-l-2 pl-3 text-[13px] text-ink-2 leading-relaxed">
          {quote}
        </blockquote>
        <form onSubmit={save} className="flex flex-col gap-3">
          <Textarea
            autoFocus
            value={text}
            maxLength={5000}
            onChange={(event) => setText(event.target.value)}
            placeholder={t('bookNotePlaceholder')}
            aria-label={t('bookAddNote')}
            className="min-h-28 text-ink"
          />
          {state === 'failed' ? <p className="text-[12px] text-danger">{t('bookHighlightFailed')}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('bookCancel')}
            </Button>
            <Button type="submit" disabled={state === 'saving'}>
              {t('bookSaveNote')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

interface ReaderHighlightsProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  annotations: BookAnnotation[]
  onPick: (annotation: BookAnnotation) => void
  onEdit: (annotation: BookAnnotation) => void
  onRemove: (annotation: BookAnnotation) => void
}

export function ReaderHighlights({ open, onOpenChange, annotations, onPick, onEdit, onRemove }: ReaderHighlightsProps) {
  const { t } = useTranslation()
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="gap-0 bg-ground-raise p-0">
        <SheetTitle className="border-line border-b px-5 py-4 font-semibold text-[15px] text-ink">
          {t('bookHighlights')}
        </SheetTitle>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {annotations.length === 0 ? (
            <p className="px-3 py-4 text-[13px] text-ink-3">{t('bookNoHighlights')}</p>
          ) : (
            <ul aria-label={t('bookHighlights')} className="flex flex-col gap-1">
              {annotations.map((annotation) => (
                <li key={annotation.id} className="group relative rounded-lg hover:bg-glass">
                  <button
                    type="button"
                    onClick={() => onPick(annotation)}
                    className="block w-full py-2.5 pr-16 pl-4 text-left"
                  >
                    <span
                      aria-hidden
                      className="absolute top-3 bottom-3 left-1.5 w-[3px] rounded-full"
                      style={{ background: HIGHLIGHT_COLORS[annotation.color] }}
                    />
                    {annotation.chapter ? (
                      <span className="mb-1 block truncate text-[11px] text-ink-3">{annotation.chapter}</span>
                    ) : null}
                    <span className="line-clamp-3 text-[13px] text-ink leading-relaxed">{annotation.quote}</span>
                    {annotation.note ? (
                      <span className="mt-1.5 block whitespace-pre-wrap text-[13px] text-ink-2">{annotation.note}</span>
                    ) : null}
                  </button>
                  <div className="absolute top-1.5 right-1.5 flex opacity-60 group-hover:opacity-100">
                    <MenuIcon
                      label={annotation.note ? t('bookEditNote') : t('bookAddNote')}
                      onClick={() => onEdit(annotation)}
                    >
                      <NotebookPen className="size-4" />
                    </MenuIcon>
                    <MenuIcon label={t('bookRemoveHighlight')} onClick={() => onRemove(annotation)}>
                      <Trash2 className="size-4" />
                    </MenuIcon>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
