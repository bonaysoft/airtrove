import type { MediaSearchItem } from '@shared/types/metadata'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router'
import { GlobalSearchTrigger } from '@/app/app-shell/global-search'
import { SidebarButton } from '@/app/app-shell/sidebar-drawer'
import { TopBar } from '@/app/app-shell/top-bar'
import { TopbarActions } from '@/app/app-shell/topbar-actions'
import type { TopbarBackMode, TopbarOverride } from '@/app/app-shell/types'
import { getRouteMedia, type RouteMedia } from '@/shared/lib/routes'
import { Button } from '@/shared/ui/button'

interface TopbarCopy {
  title: string
  subtitle: string
  backTo?: string
  backMode?: TopbarBackMode
}

export function AppTopbar({ override }: { override: TopbarOverride | null }) {
  const navigate = useNavigate()
  const location = useLocation()
  const { t } = useTranslation()
  const pageCopy =
    override?.pathname === location.pathname ? override : getTopbarCopy(location.pathname, location.state, t)
  const isDetailPage = Boolean(getRouteMedia(location.pathname)) || isResourceDetailPath(location.pathname)
  const showBackButton = isDetailPage || Boolean(pageCopy.backTo)
  const hideSearch = override?.pathname === location.pathname && override.hideSearch
  function handleBack() {
    if (pageCopy.backMode === 'history') {
      navigate(-1)
      return
    }

    if (pageCopy.backTo) {
      navigate(pageCopy.backTo, { replace: pageCopy.backMode === 'replace' })
      return
    }

    navigate(-1)
  }

  return (
    <TopBar>
      <header className="border-b bg-background px-4 pt-[calc(0.75rem+var(--safe-top))] pb-3 sm:px-6 lg:px-8">
        <div className="mx-auto flex max-w-[1680px] flex-col gap-3">
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <SidebarButton />
              {showBackButton ? (
                <Button
                  type="button"
                  onClick={handleBack}
                  variant="outline"
                  size="icon-lg"
                  className="shrink-0 rounded-full"
                  aria-label={t('back')}
                >
                  <ArrowLeft />
                </Button>
              ) : null}
              <div className="min-w-0">
                <h1 className="truncate font-semibold text-xl leading-none sm:text-2xl">{pageCopy.title}</h1>
                <p className="mt-1 truncate text-muted-foreground text-sm">{pageCopy.subtitle}</p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {override?.pathname === location.pathname ? override.actions : null}
              {!hideSearch ? <GlobalSearchTrigger className="hidden w-[300px] md:inline-flex" /> : null}
              <TopbarActions />
            </div>
          </div>
          {!hideSearch ? <GlobalSearchTrigger className="h-11 w-full min-w-0 md:hidden" /> : null}
        </div>
      </header>
    </TopBar>
  )
}

function getTopbarCopy(pathname: string, state: unknown, t: (key: string) => string): TopbarCopy {
  const routeMedia = getRouteMedia(pathname)
  if (routeMedia) {
    const stateMedia = getStateMedia(state, routeMedia)
    return {
      title: stateMedia?.title ?? (routeMedia.kind === 'movie' ? t('movie') : t('tv')),
      subtitle: stateMedia?.releaseYear
        ? `${routeMedia.kind === 'movie' ? t('movie') : t('tv')} / ${stateMedia.releaseYear}`
        : `${routeMedia.kind === 'movie' ? t('movie') : t('tv')} / TMDB ${routeMedia.id}`,
    }
  }
  if (pathname === '/settings') {
    return {
      title: t('settings'),
      subtitle: t('settingsSubtitle'),
    }
  }
  return {
    title: t('discover'),
    subtitle: t('discoverSubtitle'),
  }
}

function isResourceDetailPath(pathname: string) {
  return /^\/(?:music|books)\/[^/]+$/.test(pathname) || /^\/library\/music\/(?:playlists|albums)\/[^/]+$/.test(pathname)
}

function getStateMedia(state: unknown, routeMedia: RouteMedia): MediaSearchItem | undefined {
  if (!state || typeof state !== 'object' || !('media' in state)) return undefined

  const media = (state as { media?: MediaSearchItem }).media
  if (media?.kind !== routeMedia.kind || media.id !== routeMedia.id) return undefined

  return media
}
