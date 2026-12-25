import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router'
import { isNavigationItemActive, visibleNavigationGroups } from '@/app/app-shell/navigation'
import { PendingRequestsBadge } from '@/app/app-shell/pending-requests-badge'
import { UserPanel } from '@/app/app-shell/user-panel'
import { useAuth } from '@/app/providers/auth'
import { cn } from '@/shared/lib/utils'

export function AppSidebar() {
  return (
    <nav className="fixed inset-y-0 left-0 z-50 hidden w-(--side-bar) flex-col border-line border-r bg-rail pt-[calc(22px+var(--safe-top))] pr-3.5 pb-[calc(0.875rem+var(--safe-bottom))] pl-[calc(0.875rem+var(--safe-left))] lg:flex">
      <SidebarContent />
    </nav>
  )
}

export function SidebarContent({ close }: { close?: ReactNode }) {
  return (
    <>
      <div className="flex items-center justify-between px-2.5 pt-1 pb-[22px]">
        <AppBrand />
        {close}
      </div>
      <SidebarMenuScroller className="-mr-3" scrollerClassName="pr-1" fadeClassName="from-rail to-rail/0">
        <AppNavigationMenu />
      </SidebarMenuScroller>
      <div className="pt-2">
        <UserPanel />
      </div>
    </>
  )
}

function SidebarMenuScroller({
  className,
  scrollerClassName,
  fadeClassName,
  children,
}: {
  className?: string
  scrollerClassName?: string
  fadeClassName: string
  children: ReactNode
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [moreBelow, setMoreBelow] = useState(false)

  useEffect(() => {
    const node = scrollerRef.current
    if (!node) return
    const update = () => {
      setMoreBelow(node.scrollHeight - node.scrollTop - node.clientHeight > 1)
    }
    update()
    node.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(node)
    if (node.firstElementChild) observer.observe(node.firstElementChild)
    return () => {
      node.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [])

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      <div
        ref={scrollerRef}
        data-sidebar-scroller=""
        className={cn('y-scroller min-h-0 flex-1 overflow-y-auto', scrollerClassName)}
      >
        {children}
      </div>
      <div
        aria-hidden="true"
        data-sidebar-overflow={moreBelow ? 'true' : 'false'}
        className={cn(
          'pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t transition-opacity duration-200',
          fadeClassName,
          moreBelow ? 'opacity-100' : 'opacity-0',
        )}
      />
    </div>
  )
}

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="8 8 48 48" aria-hidden="true" className={cn('size-6 shrink-0', className)}>
      <g transform="translate(0 -1)" fill="var(--ink)">
        <path d="M10 26C10 10 54 10 54 26Z" />
        <rect x="10" y="31" width="44" height="21" rx="5" />
        <path
          d="M32 18.5 41 28.5 32 38.5 23 28.5Z"
          fill="var(--brand-gem)"
          stroke="var(--ground)"
          strokeWidth="3.5"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  )
}

function AppBrand() {
  return (
    <Link to="/" className="flex items-center gap-2.5 font-bold text-[19px] text-ink tracking-[-0.01em]">
      <BrandMark />
      Airtrove
    </Link>
  )
}

function AppNavigationMenu() {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const location = useLocation()

  return (
    <ul aria-label={t('mainNavigation')} className="flex flex-col gap-0.5">
      {visibleNavigationGroups(isAdmin).map((group) => (
        <Fragment key={group.id}>
          {group.labelKey ? (
            <li className="mt-5 px-2.5 pb-1.5 font-semibold text-[12px] text-ink-3" data-nav-group-label>
              {t(group.labelKey)}
            </li>
          ) : null}
          {group.items.map((item) => {
            const label = t(item.labelKey)
            const Icon = item.icon
            const active = isNavigationItemActive(item, location, isAdmin)
            const small = group.id !== 'content'
            return (
              <li key={item.to}>
                <Link
                  to={item.to}
                  data-active={active ? '' : undefined}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'flex items-center gap-3 rounded-[10px] px-2.5 font-medium text-ink-2 transition-colors hover:bg-glass hover:text-ink focus-visible:outline-2 focus-visible:outline-brand',
                    small ? 'py-[7px] text-[14px]' : 'py-[9px] text-[15px]',
                    active && 'bg-glass-hover text-ink',
                  )}
                >
                  <Icon className={cn('shrink-0', small ? 'size-[17px]' : 'size-5')} strokeWidth={1.8} />
                  <span>{label}</span>
                  {item.badge === 'pendingRequests' ? <PendingRequestsBadge /> : null}
                </Link>
              </li>
            )
          })}
        </Fragment>
      ))}
    </ul>
  )
}
