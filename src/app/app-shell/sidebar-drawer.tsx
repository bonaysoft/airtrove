import { Dialog } from '@base-ui/react/dialog'
import { PanelLeft } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router'
import { SidebarContent } from '@/app/app-shell/app-sidebar'
import { useTabletLayout } from '@/shared/lib/hooks/use-media-query'
import { cn } from '@/shared/lib/utils'
import { Sheet, SheetClose, SheetContent, SheetTrigger } from '@/shared/ui/sheet'

const drawer = Dialog.createHandle()

export function SidebarDrawer() {
  return useTabletLayout() ? <OpenableSidebar /> : null
}

function OpenableSidebar() {
  const { t } = useTranslation()
  const location = useLocation()

  // biome-ignore lint/correctness/useExhaustiveDependencies: every navigation closes the drawer
  useEffect(() => drawer.close(), [location.key])

  return (
    <Sheet handle={drawer}>
      <SheetContent
        side="left"
        showCloseButton={false}
        aria-label={t('sidebar')}
        className="gap-0 border-line bg-rail pt-[22px] pr-3.5 pb-3.5 pl-[calc(0.875rem+var(--safe-left))] data-[side=left]:w-[calc(280px+var(--safe-left))] data-[side=left]:sm:w-[calc(280px+var(--safe-left))]"
      >
        <SidebarContent
          close={
            <SheetClose
              aria-label={t('sidebarClose')}
              className="-my-2 -mr-1.5 grid size-11 shrink-0 place-items-center rounded-full text-ink-2 transition-colors hover:bg-glass hover:text-ink"
            >
              <PanelLeft className="size-5" strokeWidth={1.8} aria-hidden="true" />
            </SheetClose>
          }
        />
      </SheetContent>
    </Sheet>
  )
}

export function SidebarButton({ className }: { className?: string }) {
  const { t } = useTranslation()
  if (!useTabletLayout()) return null
  return (
    <SheetTrigger
      handle={drawer}
      aria-label={t('sidebarOpen')}
      className={cn(
        '-ml-1.5 grid size-11 shrink-0 place-items-center rounded-full bg-ground/45 text-ink backdrop-blur-[12px] transition-colors hover:bg-glass',
        className,
      )}
    >
      <PanelLeft className="size-5" strokeWidth={1.8} aria-hidden="true" />
    </SheetTrigger>
  )
}
