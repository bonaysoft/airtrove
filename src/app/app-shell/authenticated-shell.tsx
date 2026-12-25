import { useRef, useState } from 'react'
import { Navigate, Outlet, useMatches } from 'react-router'
import { AppSidebar } from '@/app/app-shell/app-sidebar'
import { AppTopbar } from '@/app/app-shell/app-topbar'
import { GlobalSearchProvider } from '@/app/app-shell/global-search'
import { SidebarDrawer } from '@/app/app-shell/sidebar-drawer'
import { TabBar } from '@/app/app-shell/tab-bar'
import { TopBarPlace } from '@/app/app-shell/top-bar'
import { routeOwnsPageHeader, type TopbarOverride } from '@/app/app-shell/types'
import { usePageScroll } from '@/app/app-shell/use-page-scroll'
import { useAuth } from '@/app/providers/auth'
import { MusicPlayerProvider, useMusicPlayer } from '@/app/providers/music-player'
import { MiniPlayer } from '@/features/music/mini-player'
import { RequestComposerProvider } from '@/features/requests/request-composer'
import { useOnboarding } from '@/shared/lib/hooks/use-onboarding'
import { cn } from '@/shared/lib/utils'

export function AuthenticatedShell() {
  return (
    <GlobalSearchProvider>
      <RequestComposerProvider>
        <MusicPlayerProvider>
          <AuthenticatedShellContent />
        </MusicPlayerProvider>
      </RequestComposerProvider>
    </GlobalSearchProvider>
  )
}

function AuthenticatedShellContent() {
  const { isAdmin } = useAuth()
  const onboarding = useOnboarding(isAdmin)
  const [topbarOverride, setTopbarOverride] = useState<TopbarOverride | null>(null)
  const ownsPageHeader = useMatches().some((match) => routeOwnsPageHeader(match.handle))
  const { current, book } = useMusicPlayer()
  const [topBarPlace, setTopBarPlace] = useState<HTMLElement | null>(null)
  const page = useRef<HTMLElement | null>(null)
  usePageScroll(page)

  if (isAdmin && onboarding.data?.required) {
    return <Navigate to="/onboarding" replace />
  }

  return (
    <div className="fixed inset-0 flex flex-col bg-ground pr-(--safe-right) pb-(--tab-bar) pl-(--side-bar) text-ink">
      <AppSidebar />
      <div ref={setTopBarPlace} className="relative z-30 shrink-0" />
      <main
        ref={page}
        tabIndex={-1}
        data-page-scroller
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden outline-none"
      >
        <div className={cn('relative flex min-h-full min-w-0 flex-col', (current || book) && 'pb-[84px] sm:pb-[96px]')}>
          <TopBarPlace value={topBarPlace}>
            {ownsPageHeader ? null : <AppTopbar override={topbarOverride} />}
            <Outlet context={{ setTopbarOverride }} />
          </TopBarPlace>
        </div>
      </main>
      <MiniPlayer />
      <TabBar />
      <SidebarDrawer />
    </div>
  )
}
