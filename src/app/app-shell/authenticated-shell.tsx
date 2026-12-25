import { useEffect, useState } from 'react'
import { Navigate, Outlet, useLocation, useMatches, useNavigationType } from 'react-router'
import { AppSidebar } from '@/app/app-shell/app-sidebar'
import { AppTopbar } from '@/app/app-shell/app-topbar'
import { GlobalSearchProvider } from '@/app/app-shell/global-search'
import { SidebarDrawer } from '@/app/app-shell/sidebar-drawer'
import { TabBar } from '@/app/app-shell/tab-bar'
import { routeOwnsPageHeader, type TopbarOverride } from '@/app/app-shell/types'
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

  if (isAdmin && onboarding.data?.required) {
    return <Navigate to="/onboarding" replace />
  }

  return (
    <div className="min-h-dvh bg-ground text-ink">
      <AppSidebar />
      <main
        className={cn(
          'relative flex min-h-dvh min-w-0 flex-col pr-(--safe-right) pb-(--tab-bar) pl-(--side-bar)',
          (current || book) && 'pb-[calc(84px+var(--tab-bar))] sm:pb-[calc(96px+var(--tab-bar))]',
        )}
      >
        <ScrollToTop />
        {ownsPageHeader ? null : <AppTopbar override={topbarOverride} />}
        <Outlet context={{ setTopbarOverride }} />
      </main>
      <MiniPlayer />
      <TabBar />
      <SidebarDrawer />
    </div>
  )
}

function ScrollToTop() {
  const location = useLocation()
  const navigationType = useNavigationType()

  useEffect(() => {
    const keepScroll = (location.state as { keepScroll?: boolean } | null)?.keepScroll
    if (navigationType === 'POP' || !location.key || keepScroll) return
    window.scrollTo({ top: 0, left: 0 })
  }, [location.key, location.state, navigationType])

  return null
}
