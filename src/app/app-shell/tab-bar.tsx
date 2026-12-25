import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router'
import { BrandMark } from '@/app/app-shell/app-sidebar'
import { isNavigationItemActive, tabBarItems } from '@/app/app-shell/navigation'
import { useCompactLayout } from '@/shared/lib/hooks/use-media-query'
import { cn } from '@/shared/lib/utils'

export function TabBar() {
  const { t } = useTranslation()
  const location = useLocation()
  if (!useCompactLayout()) return null
  return (
    <nav
      aria-label={t('tabBar')}
      className="fixed bottom-0 left-0 z-40 border-line pb-(--safe-bottom) pl-(--safe-left) max-tablet:right-0 max-tablet:h-(--tab-bar) max-tablet:border-t max-tablet:bg-ground/90 max-tablet:pr-(--safe-right) max-tablet:backdrop-blur-xl tablet:top-0 tablet:w-(--side-bar) tablet:border-r tablet:bg-rail tablet:pt-(--safe-top)"
    >
      <BrandMark className="mx-auto my-5 size-7 max-tablet:hidden" />
      <ul className="max-tablet:grid max-tablet:h-full max-tablet:grid-cols-4 tablet:flex tablet:flex-col tablet:gap-1.5 tablet:px-1.5">
        {tabBarItems.map((item) => {
          const Icon = item.icon
          const active = isNavigationItemActive(item, location)
          return (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex h-full flex-col items-center justify-center gap-1 text-center font-medium text-[11px] text-ink-3 leading-tight focus-visible:-outline-offset-2 tablet:min-h-[60px] tablet:rounded-[10px]',
                  active && 'font-semibold text-ink tablet:bg-glass-hover',
                )}
              >
                <Icon className="size-[22px]" strokeWidth={active ? 2.2 : 1.8} aria-hidden="true" />
                <span className="max-w-full px-1 max-tablet:truncate">{t(item.labelKey)}</span>
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
