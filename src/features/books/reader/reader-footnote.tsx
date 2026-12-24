import type { FoliateView } from 'foliate-js/view.js'
import { useCallback, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui/dialog'

export function ReaderFootnote({ note, onClose }: { note: FoliateView | null; onClose: () => void }) {
  const { t } = useTranslation()
  const attach = useCallback(
    (element: HTMLDivElement | null) => {
      if (element && note && note.parentElement !== element) element.replaceChildren(note)
    },
    [note],
  )

  useEffect(
    () => () => {
      note?.close()
      note?.remove()
    },
    [note],
  )

  return (
    <Dialog open={note !== null} onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="max-w-md gap-3 bg-ground-raise">
        <DialogTitle className="font-semibold text-[15px] text-ink">{t('bookFootnote')}</DialogTitle>
        <div ref={attach} data-testid="reader-footnote" className="h-[min(40vh,320px)] overflow-hidden" />
      </DialogContent>
    </Dialog>
  )
}
