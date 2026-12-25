import { ChevronRight, LogOut } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { type NavigationItem, visibleNavigationGroups } from '@/app/app-shell/navigation'
import { PendingRequestsBadge } from '@/app/app-shell/pending-requests-badge'
import { UserAvatar } from '@/app/app-shell/user-avatar'
import { isAdminUser, useAuth } from '@/app/providers/auth'
import { signOut } from '@/shared/lib/identity'

type MenuItem = Pick<NavigationItem, 'to' | 'labelKey' | 'icon' | 'badge'>

export function PhoneMenu({ settings }: { settings: MenuItem[] }) {
  const { t } = useTranslation()
  const { user, isAdmin } = useAuth()
  const groups = visibleNavigationGroups(isAdmin)
  const mine = groups.find((group) => group.id === 'mine')
  const admin = groups.find((group) => group.id === 'admin')

  async function handleSignOut() {
    await signOut()
    window.location.assign('/login')
  }

  return (
    <main className="mx-auto grid w-full max-w-[640px] gap-6 px-4 pt-5 pb-10">
      <div className="flex items-center gap-3.5">
        <UserAvatar className="size-14 text-[20px]" />
        <div className="min-w-0">
          <b className="block truncate font-bold text-[18px] text-ink">{user.name}</b>
          <span className="block truncate text-[14px] text-ink-3">
            {user.email ?? t(isAdminUser(user) ? 'administrator' : 'standardUser')}
          </span>
        </div>
      </div>
      {mine ? <MenuGroup label={t('navGroupMine')} items={mine.items} /> : null}
      <MenuGroup label={t('settings')} items={settings} />
      {admin ? <MenuGroup label={t('navGroupAdmin')} items={admin.items} /> : null}
      <button
        type="button"
        onClick={() => void handleSignOut()}
        className="flex min-h-12 items-center gap-3 rounded-[14px] bg-glass px-4 text-left font-medium text-[15px] text-danger"
      >
        <LogOut className="size-[18px] shrink-0" strokeWidth={1.8} aria-hidden="true" />
        {t('signOut')}
      </button>
    </main>
  )
}

function MenuGroup({ label, items }: { label: string; items: MenuItem[] }) {
  return (
    <nav aria-label={label}>
      <h2 className="px-1 pb-2 font-semibold text-[13px] text-ink-3">{label}</h2>
      <ul className="divide-y divide-line overflow-hidden rounded-[14px] bg-glass">
        {items.map((item) => (
          <MenuRow key={item.to} item={item} />
        ))}
      </ul>
    </nav>
  )
}

function MenuRow({ item }: { item: MenuItem }) {
  const { t } = useTranslation()
  const Icon = item.icon
  return (
    <li>
      <Link
        to={item.to}
        className="flex min-h-12 items-center gap-3 px-4 font-medium text-[15px] text-ink transition-colors hover:bg-glass-hover focus-visible:-outline-offset-2"
      >
        <Icon className="size-[18px] shrink-0 text-ink-2" strokeWidth={1.8} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t(item.labelKey)}</span>
        {item.badge === 'pendingRequests' ? <PendingRequestsBadge /> : null}
        <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
      </Link>
    </li>
  )
}
