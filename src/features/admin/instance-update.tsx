import type { InstanceVersion } from '@shared/types/platform'
import { SYNC_FORK_DOCS_URL } from '@shared/version'
import { ArrowUpRight } from 'lucide-react'
import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { adminButtonClass, adminButtonLightClass, DotLabel } from '@/features/admin/admin-ui'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/shared/ui/sheet'

const Markdown = lazy(() => import('@/shared/ui/markdown'))

export function InstanceUpdate({ version }: { version?: InstanceVersion }) {
  const { t } = useTranslation()
  if (!version?.updateAvailable || !version.latest) return null
  const { latest } = version
  return (
    <Sheet>
      <SheetTrigger className="inline-flex h-[26px] shrink-0 items-center rounded-full bg-glass-hover px-2.5 font-semibold transition-colors hover:bg-ink/20">
        <DotLabel tone="ok">{t('siteUpdateBadge')}</DotLabel>
      </SheetTrigger>
      <SheetContent className="gap-0 bg-ground-raise p-0 data-[side=right]:sm:max-w-[560px]">
        <SheetHeader className="shrink-0 border-line border-b px-6 pt-5 pr-14 pb-4">
          <SheetTitle className="font-semibold text-[18px] text-ink tracking-[-0.02em]">
            {t('siteUpdateBadge')}
          </SheetTitle>
          <SheetDescription className="font-mono text-[13px] text-ink-3">
            {`v${version.current} → ${latest.tagName}`}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {latest.notes ? (
            <section aria-label={t('siteUpdateWhatChanged')}>
              <Suspense fallback={<p className="text-[13px] text-ink-3">{t('loading')}</p>}>
                <Markdown>{latest.notes}</Markdown>
              </Suspense>
            </section>
          ) : null}
        </div>
        <SheetFooter className="shrink-0 gap-3 border-line border-t px-6 py-4">
          <p className="text-[13px] text-ink-2 leading-relaxed">{t('siteUpdateSyncForkGuide')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <a href={SYNC_FORK_DOCS_URL} target="_blank" rel="noreferrer" className={adminButtonLightClass}>
              {t('siteUpdateSyncForkLink')}
              <ArrowUpRight aria-hidden="true" />
            </a>
            <a href={latest.url} target="_blank" rel="noreferrer" className={adminButtonClass}>
              {t('siteUpdateReleaseNotes')}
              <ArrowUpRight aria-hidden="true" />
            </a>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
