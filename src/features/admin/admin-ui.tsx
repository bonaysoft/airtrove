import type { StorageUsage } from '@shared/types/library'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { GlobalSearchTrigger } from '@/app/app-shell/global-search'
import { PhoneBack } from '@/app/app-shell/phone-back'
import { SidebarButton } from '@/app/app-shell/sidebar-drawer'
import { TopbarActions } from '@/app/app-shell/topbar-actions'
import { dateLocale } from '@/features/requests/request-status'
import { cn } from '@/shared/lib/utils'

dayjs.extend(relativeTime)

type Translate = (key: string, options?: Record<string, unknown>) => string

export function AdminBar({
  title,
  tabs,
  mark,
  back = '/settings',
}: {
  title: string
  tabs?: AdminTab[]
  mark?: ReactNode
  back?: string | null
}) {
  return (
    <header
      className={cn(
        'sticky top-0 z-30 flex h-bar items-center gap-3 border-line border-b bg-[linear-gradient(180deg,color-mix(in_srgb,var(--ground)_95%,transparent),color-mix(in_srgb,var(--ground)_75%,transparent))] px-4 backdrop-blur-[16px] sm:gap-7 sm:px-8',
        tabs && 'max-sm:gap-2',
      )}
    >
      <SidebarButton className="-mr-4" />
      {back ? <PhoneBack to={back} /> : null}
      <h1
        className={cn(
          'min-w-0 truncate font-bold text-[22px] text-ink tracking-[-0.01em]',
          tabs && 'shrink-0 max-sm:text-[19px]',
        )}
      >
        {title}
      </h1>
      {mark}
      {tabs ? <AdminTabs label={title} tabs={tabs} /> : null}
      <span className={cn('flex-1 max-md:hidden', tabs && 'max-lg:hidden')} />
      {mark ? (
        <GlobalSearchTrigger compact className="ml-auto md:hidden" />
      ) : (
        <GlobalSearchTrigger className={cn('h-10 min-w-0 flex-1', tabs ? 'max-sm:hidden lg:hidden' : 'md:hidden')} />
      )}
      <GlobalSearchTrigger className={cn('hidden w-[320px]', tabs ? 'lg:inline-flex' : 'md:inline-flex')} />
      {tabs ? <span className="flex-1 sm:hidden" /> : null}
      <TopbarActions />
    </header>
  )
}

export interface AdminTab {
  label: string
  to: string
  current: boolean
}

function AdminTabs({ label, tabs }: { label: string; tabs: AdminTab[] }) {
  return (
    <nav aria-label={label} className="x-scroller flex h-full min-w-0 items-stretch gap-1 overflow-x-auto sm:ml-4">
      {tabs.map((tab) => (
        <Link
          key={tab.to}
          to={tab.to}
          aria-current={tab.current ? 'page' : undefined}
          className={cn(
            'flex shrink-0 items-center whitespace-nowrap border-transparent border-b-2 px-2 font-semibold text-[15px] text-ink-3 transition-colors hover:text-ink sm:px-3',
            tab.current && 'border-ink text-ink',
          )}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  )
}

export function AdminMain({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <main className={cn('w-full min-w-0 max-w-[1240px] px-4 pt-5 pb-16 sm:px-8 lg:px-[56px]', className)}>
      {children}
    </main>
  )
}

export function AdminSection({
  title,
  summary,
  actions,
  children,
}: {
  title: string
  summary?: ReactNode
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="mt-10 first:mt-0">
      <div className="mb-3.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h2 className="font-bold text-[15px] text-ink">{title}</h2>
        {summary ? <small className="font-medium text-[13px] text-ink-3">{summary}</small> : null}
        {actions ? <span className="ml-auto flex items-center gap-2">{actions}</span> : null}
      </div>
      {children}
    </section>
  )
}

export const adminCardClass = 'rounded-2xl border border-line bg-ground-raise p-5'
export const adminButtonClass =
  'inline-flex h-[34px] shrink-0 items-center gap-[7px] whitespace-nowrap rounded-[9px] bg-glass-hover px-3.5 font-semibold text-[13px] text-ink transition-colors hover:bg-ink/20 disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5'
export const adminButtonLightClass =
  'inline-flex h-[34px] shrink-0 items-center gap-[7px] whitespace-nowrap rounded-[9px] bg-brand px-3.5 font-semibold text-[13px] text-brand-ink transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5'

export function DotLabel({ tone, children }: { tone: 'ok' | 'warn' | 'off'; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-[7px] whitespace-nowrap text-[13px] text-ink-2">
      <i
        aria-hidden="true"
        className={cn(
          'size-2 rounded-full',
          tone === 'ok' && 'bg-ready',
          tone === 'warn' && 'bg-in-flight',
          tone === 'off' && 'bg-ink-3',
        )}
      />
      {children}
    </span>
  )
}

export const CAPACITY_KINDS = [
  { key: 'movie', className: 'bg-kind-movie' },
  { key: 'series', className: 'bg-kind-series' },
  { key: 'music', className: 'bg-kind-music' },
  { key: 'book', className: 'bg-kind-book' },
  { key: 'unidentified', className: 'bg-kind-other' },
] as const

export const NEARLY_FULL_RATIO = 0.9

function contentBytes(usage: StorageUsage | undefined): number {
  return CAPACITY_KINDS.reduce((sum, { key }) => sum + (usage?.byKind[key] ?? 0), 0)
}

export interface StorageCapacity {
  usedBytes: number
  totalBytes: number | null
  freeBytes: number | null
  ratio: number | null
  nearlyFull: boolean
}

export function storageCapacity(usage: StorageUsage | undefined): StorageCapacity {
  const content = contentBytes(usage)
  const usedBytes = usage?.usedBytes ?? content
  const totalBytes = usage?.totalBytes ?? null
  const ratio = totalBytes ? Math.min(1, usedBytes / totalBytes) : null
  return {
    usedBytes,
    totalBytes,
    freeBytes: totalBytes === null ? null : Math.max(0, totalBytes - usedBytes),
    ratio,
    nearlyFull: ratio !== null && ratio >= NEARLY_FULL_RATIO,
  }
}

export function CapacityBar({ usage, className }: { usage: StorageUsage | undefined; className?: string }) {
  const { t } = useTranslation()
  const capacity = storageCapacity(usage)
  const content = contentBytes(usage)
  const scale = Math.max(capacity.totalBytes ?? 0, content)
  const label = CAPACITY_KINDS.filter(({ key }) => (usage?.byKind[key] ?? 0) > 0)
    .map(({ key }) => `${t(`capacityKind_${key}`)} ${formatSize(usage?.byKind[key] ?? 0)}`)
    .join(', ')
  return (
    <div
      role="img"
      aria-label={label || t('capacityEmpty')}
      className={cn('flex h-2.5 overflow-hidden rounded-[5px] bg-glass', className)}
    >
      {scale > 0
        ? CAPACITY_KINDS.map(({ key, className: color }) => {
            const bytes = usage?.byKind[key] ?? 0
            if (bytes <= 0) return null
            return <i key={key} className={cn('block h-full', color)} style={{ width: `${(bytes / scale) * 100}%` }} />
          })
        : null}
    </div>
  )
}

export function CapacityLegend({ usage, sizes = false }: { usage?: StorageUsage; sizes?: boolean }) {
  const { t } = useTranslation()
  const kinds = sizes ? CAPACITY_KINDS.filter(({ key }) => (usage?.byKind[key] ?? 0) > 0) : CAPACITY_KINDS
  if (kinds.length === 0) return null
  return (
    <div className="mt-2.5 flex flex-wrap gap-4 text-[12px] text-ink-3">
      {kinds.map(({ key, className }) => (
        <span key={key} className="inline-flex items-center gap-1.5">
          <i className={cn('inline-block size-2 rounded-[2px]', className)} aria-hidden="true" />
          {t(`capacityKind_${key}`)}
          {sizes ? <span className="tabular-nums">{formatSize(usage?.byKind[key] ?? 0)}</span> : null}
        </span>
      ))}
    </div>
  )
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const

function sizeUnit(bytes: number): number {
  let unit = 0
  while (unit < SIZE_UNITS.length - 1 && bytes >= 1024 ** (unit + 1)) unit += 1
  return unit
}

function sizeAmount(bytes: number, unit: number): string {
  const value = bytes / 1024 ** unit
  const digits = unit === 0 || value >= 100 ? 0 : value >= 1 ? 1 : 2
  return Number(value.toFixed(digits)).toLocaleString('en-US', { maximumFractionDigits: digits })
}

export function formatSize(bytes: number): string {
  const unit = sizeUnit(Math.max(0, bytes))
  return `${sizeAmount(Math.max(0, bytes), unit)} ${SIZE_UNITS[unit]}`
}

export function formatSizeLike(bytes: number, like: number): string {
  const unit = sizeUnit(Math.max(0, like))
  return `${sizeAmount(Math.max(0, bytes), unit)} ${SIZE_UNITS[unit]}`
}

export function formatSizeOf(used: number, total: number): string {
  const unit = sizeUnit(total)
  return `${sizeAmount(Math.max(0, used), unit)} / ${sizeAmount(total, unit)} ${SIZE_UNITS[unit]}`
}

export function formatTraffic(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}`
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatSize(bytesPerSecond)}/s`
}

export function spokenDay(value: string, t: Translate, language: string): string {
  const day = dayjs(value).locale(dateLocale(language))
  if (day.isSame(dayjs(), 'day')) return t('dayToday')
  if (day.isSame(dayjs().subtract(1, 'day'), 'day')) return t('dayYesterday')
  return day.format(t('requestDayFormat'))
}

export function isRecentDay(value: string): boolean {
  return dayjs(value).isAfter(dayjs().subtract(1, 'day').startOf('day'))
}

export function fromNow(value: string | number, language: string): string {
  return dayjs(value).locale(dateLocale(language)).fromNow()
}
