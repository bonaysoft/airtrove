import type { LucideIcon } from 'lucide-react'
import {
  Bell,
  BookOpen,
  CalendarDays,
  Clock3,
  Database,
  Film,
  Globe,
  Home,
  Inbox,
  ListMusic,
  ListTodo,
  Monitor,
  Music,
  Search,
  Server,
  Tag,
  Users,
} from 'lucide-react'

export interface NavigationItem {
  labelKey: string
  icon: LucideIcon
  to: string
  matchPrefixes?: string[]
  exact?: boolean
  matchSearch?: { key: string; value: string | null }
  badge?: 'pendingRequests'
}

export interface NavigationGroup {
  id: 'content' | 'mine' | 'admin'
  labelKey: string | null
  adminOnly: boolean
  items: NavigationItem[]
}

export const ADMIN_OVERVIEW_PATH = '/admin'

export const navigationGroups: NavigationGroup[] = [
  {
    id: 'content',
    labelKey: null,
    adminOnly: false,
    items: [
      { labelKey: 'navHome', icon: Home, to: '/' },
      {
        labelKey: 'navFilmsSeries',
        icon: Film,
        to: '/films',
        matchPrefixes: ['/films', '/movies', '/series', '/animations', '/library/media', '/people', '/collections'],
      },
      { labelKey: 'navMusic', icon: Music, to: '/music', matchPrefixes: ['/music', '/library/music'] },
      { labelKey: 'navBooks', icon: BookOpen, to: '/books', matchPrefixes: ['/books'] },
    ],
  },
  {
    id: 'mine',
    labelKey: 'navGroupMine',
    adminOnly: false,
    items: [
      { labelKey: 'navMediaRequests', icon: Clock3, to: '/requests' },
      { labelKey: 'navCalendar', icon: CalendarDays, to: '/calendar' },
      { labelKey: 'navPlaylists', icon: ListMusic, to: '/playlists' },
    ],
  },
  {
    id: 'admin',
    labelKey: 'navGroupAdmin',
    adminOnly: true,
    items: [
      { labelKey: 'navAdminOverview', icon: Monitor, to: ADMIN_OVERVIEW_PATH, exact: true },
      { labelKey: 'navAdminRequests', icon: Inbox, to: '/admin/requests', badge: 'pendingRequests' },
      { labelKey: 'navAdminStorages', icon: Database, to: '/admin/storages' },
      { labelKey: 'navAdminDownloads', icon: Server, to: '/admin/downloaders' },
      { labelKey: 'navAdminIndexers', icon: Search, to: '/admin/indexers' },
      { labelKey: 'navAdminMetadata', icon: Tag, to: '/admin/media-sources' },
      { labelKey: 'navAdminUsers', icon: Users, to: '/admin/users' },
      { labelKey: 'navAdminNotifications', icon: Bell, to: '/admin/notifications' },
      { labelKey: 'navAdminBackgroundTasks', icon: ListTodo, to: '/admin/background-tasks' },
      { labelKey: 'navAdminSite', icon: Globe, to: '/admin/site' },
    ],
  },
]

export function visibleNavigationGroups(isAdmin: boolean): NavigationGroup[] {
  return navigationGroups.filter((group) => isAdmin || !group.adminOnly)
}

export function isNavigationItemActive(
  item: NavigationItem,
  location: { pathname: string; search?: string },
  isAdmin = false,
): boolean {
  const [path] = item.to.split('?')
  const prefixes = item.matchPrefixes ?? [path]
  const { pathname } = location
  if (item.exact) return pathname === path
  const onPath = prefixes.some((prefix) =>
    prefix === '/' ? pathname === '/' : pathname === prefix || pathname.startsWith(`${prefix}/`),
  )
  if (!onPath) return false
  if (!item.matchSearch || !isAdmin) return true
  const params = new URLSearchParams(location.search ?? '')
  return params.get(item.matchSearch.key) === item.matchSearch.value
}

export const tabBarItems: NavigationItem[] = navigationGroups
  .filter((group) => group.id === 'content')
  .flatMap((group) => group.items)
