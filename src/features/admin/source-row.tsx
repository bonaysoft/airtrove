import { ArrowUpRight, Cloud, KeyRound, Link2, LoaderCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { adminButtonClass, adminButtonLightClass, adminCardClass } from '@/features/admin/admin-ui'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'

export const keyInputClass =
  'h-9 w-full min-w-0 rounded-[9px] border border-line bg-ground px-3 font-medium text-base mouse:text-[14px] text-ink outline-none placeholder:text-ink-3 focus-visible:border-ink-3 [&:not(:placeholder-shown)]:tracking-[.06em]'

export const sourceColumns = 'lg:grid-cols-[minmax(0,1fr)_minmax(0,320px)_minmax(0,320px)]'

export function SourceCardShell({
  icon,
  name,
  description,
  sample,
  status,
  actions,
}: {
  icon: ReactNode
  name: string
  description: ReactNode
  sample: ReactNode
  status: ReactNode
  actions: ReactNode
}) {
  return (
    <article className={adminCardClass} aria-label={name}>
      <div className={cn('grid items-center gap-x-6 gap-y-4', sourceColumns)}>
        <div className="flex min-w-0 items-center gap-3.5">
          <span className="grid size-11 flex-none place-items-center rounded-xl bg-glass-hover [&_svg]:size-[22px]">
            {icon}
          </span>
          <div className="min-w-0">
            <b className="block truncate font-bold text-[17px] text-ink">{name}</b>
            <small className="mt-0.5 block text-[13px] text-ink-3 lg:truncate">{description}</small>
          </div>
        </div>
        <div className="min-w-0 border-line max-lg:border-t max-lg:pt-4 lg:border-l lg:pl-6">{sample}</div>
        <div className="flex min-w-0 items-center gap-3">
          <span className="min-w-0 truncate">{status}</span>
          <span className="ml-auto flex flex-none items-center gap-3">{actions}</span>
        </div>
      </div>
    </article>
  )
}

export function SourceDialog({
  open,
  title,
  description,
  footerStart,
  submitLabel,
  canSubmit,
  pending,
  onOpenChange,
  onSubmit,
  children,
}: {
  open: boolean
  title: string
  description?: ReactNode
  footerStart?: ReactNode
  submitLabel: string
  canSubmit: boolean
  pending: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: () => void
  children: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-[460px]">
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (canSubmit && !pending) onSubmit()
          }}
        >
          <DialogHeader className="px-[22px] pt-5">
            <DialogTitle className="font-bold text-[17px] text-ink">{title}</DialogTitle>
            {description ? (
              <DialogDescription className="text-[13px] text-ink-3 leading-normal">{description}</DialogDescription>
            ) : null}
          </DialogHeader>
          <div className="grid gap-3 px-[22px] pt-4 pb-5">{children}</div>
          <div className="flex items-center gap-2 border-line border-t px-[22px] py-3.5">
            {footerStart}
            <span className="flex-1" />
            <button type="button" className={adminButtonClass} onClick={() => onOpenChange(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className={adminButtonLightClass} disabled={!canSubmit || pending}>
              {pending ? <LoaderCircle className="animate-spin" /> : null}
              {submitLabel}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function KeySiteLink({ site }: { site: string }) {
  const { t } = useTranslation()
  return (
    <a
      href={site}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-0.5 font-semibold text-ink-2 underline-offset-2 hover:text-ink hover:underline"
    >
      {t('metadataKeyGet')}
      <ArrowUpRight className="size-3" aria-hidden="true" />
    </a>
  )
}

export type ReadWay = 'airmeta' | 'key' | 'direct'

const READ_WAY_ICONS: Record<ReadWay, ReactNode> = { airmeta: <Cloud />, key: <KeyRound />, direct: <Link2 /> }

export function SourceControls({
  name,
  way,
  configurable,
  toggle,
  onOpen,
}: {
  name: string
  way: ReadWay | null
  configurable: boolean
  toggle?: ReactNode
  onOpen: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <button
        type="button"
        className={adminButtonClass}
        disabled={!configurable}
        aria-label={t('metadataConnectionEdit', {
          provider: name,
          connection: way ? t(`metadataWay_${way}`) : t('metadataWayUnset'),
        })}
        onClick={onOpen}
      >
        {way ? READ_WAY_ICONS[way] : <KeyRound />}
        {way ? t(`metadataWay_${way}`) : t('metadataWayUnset')}
      </button>
      <span className="flex w-9 justify-end">{toggle}</span>
    </>
  )
}

export const sampleArtClass =
  'grid flex-none place-items-center overflow-hidden rounded-[5px] bg-glass text-ink-3 [&_svg]:size-4'

export function Line({ art, live, children }: { art: ReactNode; live?: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center gap-3" aria-live={live ? 'polite' : undefined}>
      {art}
      <div className="min-w-0">{children}</div>
    </div>
  )
}
