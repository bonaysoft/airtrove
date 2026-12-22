import { LoaderCircle, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export function ConfirmDeleteButton({
  label,
  title,
  description,
  onConfirm,
  triggerClassName,
  disabled = false,
}: {
  label: string
  title: string
  description: string
  onConfirm: () => Promise<void>
  triggerClassName?: string
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)

  async function confirm() {
    setPending(true)
    try {
      await onConfirm().then(
        () => setOpen(false),
        () => undefined,
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      {triggerClassName ? (
        <button type="button" className={triggerClassName} onClick={() => setOpen(true)} disabled={disabled}>
          {label}
        </button>
      ) : (
        <Button type="button" variant="destructive" onClick={() => setOpen(true)} disabled={disabled}>
          <Trash2 data-icon="inline-start" />
          {label}
        </Button>
      )}
      <Dialog open={open} onOpenChange={(next) => (pending ? null : setOpen(next))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
            <Button type="button" variant="destructive" disabled={pending} onClick={() => void confirm()}>
              {pending ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
              {label}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
