import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router'
import { isNavigationItemActive, tabBarItems } from '@/app/app-shell/navigation'
import { usePhoneLayout } from '@/shared/lib/hooks/use-media-query'
import { cn } from '@/shared/lib/utils'

export function TabBar() {
  const { t } = useTranslation()
  const location = useLocation()
  if (!usePhoneLayout()) return null
  return (
    <nav
      aria-label={t('tabBar')}
      className="fixed inset-x-0 bottom-0 z-40 h-(--tab-bar) border-line border-t bg-ground/90 pr-(--safe-right) pb-(--safe-bottom) pl-(--safe-left) backdrop-blur-xl"
    >
      <ul className="grid h-full grid-cols-4">
        {tabBarItems.map((item) => {
          const Icon = item.icon
          const active = isNavigationItemActive(item, location)
          return (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex h-full flex-col items-center justify-center gap-1 text-center font-medium text-[11px] text-ink-3 leading-tight focus-visible:-outline-offset-2',
                  active && 'font-semibold text-ink',
                )}
              >
                <Icon className="size-[22px]" strokeWidth={active ? 2.2 : 1.8} aria-hidden="true" />
                <span className="max-w-full truncate px-1">{t(item.labelKey)}</span>
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
