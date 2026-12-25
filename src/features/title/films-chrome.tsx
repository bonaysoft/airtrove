import type { MediaKind } from '@shared/types/common'
import type { MediaSearchItem } from '@shared/types/metadata'
import { Check, ChevronDown, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { GlobalSearchTrigger } from '@/app/app-shell/global-search'
import { SidebarButton } from '@/app/app-shell/sidebar-drawer'
import { TopbarActions } from '@/app/app-shell/topbar-actions'
import { Poster, titlePath } from '@/features/title/poster'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { Skeleton } from '@/shared/ui/skeleton'

export type FilmsTab = 'library' | 'discover' | 'saved'

export const filmsTabPaths: Record<FilmsTab, string> = {
  library: '/films',
  discover: '/films/discover',
  saved: '/films/saved',
}

export function FilmsHeader({ tab }: { tab: FilmsTab }) {
  const { t } = useTranslation()
  const tabs: Array<[FilmsTab, string]> = [
    ['library', t('filmsTabLibrary')],
    ['discover', t('filmsTabDiscover')],
    ['saved', t('filmsTabSaved')],
  ]
  return (
    <KindHeader
      title={t('navFilmsSeries')}
      tabs={tabs.map(([key, label]) => ({ to: filmsTabPaths[key], label, current: key === tab }))}
    />
  )
}

export function KindHeader({
  title,
  tabs,
}: {
  title: string
  tabs: Array<{ to: string; label: string; current: boolean }>
}) {
  return (
    <header className="sticky top-0 z-30 flex h-bar items-center gap-3 border-line border-b bg-[linear-gradient(180deg,color-mix(in_srgb,var(--ground)_95%,transparent),color-mix(in_srgb,var(--ground)_75%,transparent))] px-4 backdrop-blur-[16px] sm:px-8">
      <SidebarButton />
      <div className="flex h-full min-w-0 items-center gap-7">
        <h1 className="font-bold text-[22px] text-ink tracking-[-0.01em] max-md:hidden">{title}</h1>
        <nav aria-label={title} className="x-scroller flex h-full min-w-0 items-stretch gap-1 overflow-x-auto">
          {tabs.map((tab) => (
            <Link
              key={tab.to}
              to={tab.to}
              aria-current={tab.current ? 'page' : undefined}
              className={cn(
                'flex shrink-0 items-center whitespace-nowrap border-transparent border-b-2 px-2 sm:px-3 font-semibold text-[15px] text-ink-3 transition-colors hover:text-ink',
                tab.current && 'border-ink text-ink',
              )}
            >
              {tab.label}
            </Link>
          ))}
        </nav>
      </div>
      <span className="flex-1" />
      <GlobalSearchTrigger className="hidden w-[320px] md:inline-flex" />
      <GlobalSearchTrigger compact className="md:hidden" />
      <TopbarActions />
    </header>
  )
}

export function FilterBar({ children, count }: { children: ReactNode; count?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2.5 px-4 pt-5 pb-1 sm:px-[56px] sm:pt-7">
      {children}
      {count ? <span className="ml-auto text-[14px] text-ink-3 tabular-nums">{count}</span> : null}
    </div>
  )
}

export function Segments<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: Array<{ value: T; label: string; count?: number; disabled?: boolean }>
  onChange: (value: T) => void
}) {
  return (
    <fieldset aria-label={label} className="inline-flex rounded-[10px] border-0 bg-glass p-[3px]">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={option.disabled}
          onClick={() => onChange(option.value)}
          className={cn(
            'h-8 rounded-lg px-3.5 font-semibold text-[14px] text-ink-2 transition-colors hover:text-ink disabled:pointer-events-none disabled:opacity-40',
            option.value === value && 'bg-glass-hover text-ink',
          )}
        >
          {option.label}
          {option.count === undefined ? null : (
            <>
              {' '}
              <em
                className={cn(
                  'ml-1 font-medium not-italic tabular-nums',
                  option.value === value ? 'text-ink-2' : 'text-ink-3',
                )}
              >
                {option.count}
              </em>
            </>
          )}
        </button>
      ))}
    </fieldset>
  )
}

const pillClassName =
  'inline-flex h-[38px] shrink-0 items-center gap-2 rounded-[10px] bg-glass pr-3 pl-3.5 font-medium text-[14px] text-ink-2 transition-colors hover:text-ink'

export function FilterMenu({
  label,
  value,
  options,
  onChange,
  anyLabel,
  className,
}: {
  label: string
  value: string
  options: Array<{ value: string; label: string }>
  onChange: (value: string) => void
  anyLabel?: string
  className?: string
}) {
  const { t } = useTranslation()
  const chosen = options.find((option) => option.value === value)
  const set = Boolean(anyLabel) && Boolean(chosen)
  const text = !anyLabel ? (chosen?.label ?? label) : set ? t('filterValue', { label, value: chosen?.label }) : label
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={label}
            className={cn(pillClassName, set && 'bg-glass-hover text-ink', className)}
          >
            {text}
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </button>
        }
      />
      <DropdownMenuContent align="start" sideOffset={6} className="max-h-[min(420px,60vh)] w-52 rounded-xl p-1.5">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(String(next))}>
          {anyLabel ? (
            <DropdownMenuRadioItem closeOnClick value="" className="rounded-lg px-2.5 py-2 text-[14px]">
              {anyLabel}
            </DropdownMenuRadioItem>
          ) : null}
          {options.map((option) => (
            <DropdownMenuRadioItem
              closeOnClick
              key={option.value}
              value={option.value}
              className="rounded-lg px-2.5 py-2 text-[14px]"
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function FilterToggle({
  label,
  pressed,
  onChange,
}: {
  label: string
  pressed: boolean
  onChange: (pressed: boolean) => void
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={() => onChange(!pressed)}
      className={cn(pillClassName, pressed && 'bg-glass-hover text-ink')}
    >
      {pressed ? <Check className="size-3.5" aria-hidden="true" /> : null}
      {label}
    </button>
  )
}

export function ClearFilters({ to, label }: { to: string; label: string }) {
  return (
    <Link to={to} className={pillClassName}>
      {label}
      <X className="size-3.5" aria-hidden="true" />
    </Link>
  )
}

export function PosterGrid({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <section
      aria-label={label}
      className="grid grid-cols-3 gap-x-2.5 gap-y-[18px] px-4 pt-3 pb-10 sm:grid-cols-[repeat(auto-fill,minmax(168px,1fr))] sm:gap-x-[18px] sm:gap-y-7 sm:px-[56px] sm:pt-4 sm:pb-14"
    >
      {children}
    </section>
  )
}

export function PosterGridSkeleton({ count = 12 }: { count?: number }) {
  return (
    <PosterGrid>
      {Array.from({ length: count }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
        <div key={index}>
          <Skeleton className="aspect-[2/3] w-full rounded-[10px] bg-glass" />
          <Skeleton className="mt-2.5 h-4 w-3/4 bg-glass" />
        </div>
      ))}
    </PosterGrid>
  )
}

export function GridPoster({ item, sub }: { item: MediaSearchItem; sub?: string }) {
  return <Poster item={item} sub={sub} className="w-auto min-w-0" />
}

export function MissingTitlePoster({ kind, id, sub }: { kind: MediaKind; id: number; sub?: string }) {
  const { t } = useTranslation()
  return (
    <Link to={titlePath({ kind, id })} className="block">
      <span className="block aspect-[2/3] rounded-[10px] bg-glass" />
      <span className="mt-2.5 block text-ink">{t('unknown')}</span>
      {sub ? <span className="block text-ink-3">{sub}</span> : null}
    </Link>
  )
}

export function EmptyList({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid min-h-[40vh] place-items-center px-4 text-center">
      <div>
        <p className="text-[15px] text-ink-2">{children}</p>
        {action ? <div className="mt-4">{action}</div> : null}
      </div>
    </div>
  )
}
