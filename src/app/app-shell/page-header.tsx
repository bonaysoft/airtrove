import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { GlobalSearchTrigger } from '@/app/app-shell/global-search'
import { PhoneBack } from '@/app/app-shell/phone-back'
import { SidebarButton } from '@/app/app-shell/sidebar-drawer'
import { TopBar } from '@/app/app-shell/top-bar'
import { TopbarActions } from '@/app/app-shell/topbar-actions'
import { cn } from '@/shared/lib/utils'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/shared/ui/toggle-group'

export function PageHeader({
  title,
  meta,
  toolbar,
  back,
}: {
  title: string
  meta?: ReactNode
  toolbar?: ReactNode
  back?: string
}) {
  return (
    <TopBar>
      <header className="border-b bg-background pt-(--safe-top)">
        <div className="mx-auto max-w-[1680px] px-4 sm:px-6 lg:px-8">
          <div className="flex min-h-[68px] items-center gap-3 py-3">
            <SidebarButton />
            {back ? <PhoneBack to={back} /> : null}
            <h1 className="truncate font-semibold text-2xl leading-none tracking-tight sm:text-[26px]">{title}</h1>
            {meta}
            <span className="flex-1" />
            <GlobalSearchTrigger className="hidden w-[300px] md:inline-flex" />
            <TopbarActions />
          </div>
          <GlobalSearchTrigger className="mb-3 h-11 w-full min-w-0 md:hidden" />
          {toolbar ? (
            <div className="x-scroller -mx-4 flex min-h-[50px] items-center gap-2 overflow-x-auto px-4 pb-3.5 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
              {toolbar}
            </div>
          ) : null}
        </div>
      </header>
    </TopBar>
  )
}

export function PageHeaderCount({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <span
      className="inline-flex h-6 shrink-0 items-center rounded-full bg-card px-2.5 font-semibold text-muted-foreground text-xs tabular-nums ring-1 ring-border ring-inset"
      title={label}
    >
      {children}
    </span>
  )
}

export function PageHeaderLive({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground text-sm tabular-nums">
      <span className="size-[7px] rounded-full bg-ready ring-3 ring-ready/20" aria-hidden="true" />
      {children}
    </span>
  )
}

export function ToolbarSpacer() {
  return <span className="min-w-2 flex-1" />
}

export function ToolbarDivider() {
  return <span className="mx-1 h-5 w-px shrink-0 bg-input" aria-hidden="true" />
}

export function ToolbarText({ children }: { children: ReactNode }) {
  return <span className="shrink-0 text-[13px] text-muted-foreground">{children}</span>
}

export interface SegmentOption<T extends string> {
  value: T
  label: string
  count?: number
}

const segmentGroupClassName = 'inline-flex shrink-0 gap-0.5 rounded-xl bg-muted p-[3px]'
const segmentItemClassName =
  'inline-flex h-[30px] items-center gap-1.5 rounded-[9px] px-3 font-medium text-muted-foreground text-sm whitespace-nowrap transition-colors hover:bg-transparent hover:text-foreground'
const segmentActiveClassName = 'bg-card text-foreground shadow-xs ring-1 ring-foreground/5 hover:bg-card'

function SegmentCount({ value, active }: { value: number; active: boolean }) {
  return (
    <span className={cn('text-xs tabular-nums', active ? 'text-primary' : 'text-muted-foreground/85')}>{value}</span>
  )
}

export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onValueChange,
}: {
  label: string
  value: T
  options: SegmentOption<T>[]
  onValueChange: (value: T) => void
}) {
  return (
    <ToggleGroup
      aria-label={label}
      value={[value]}
      onValueChange={(values) => {
        const next = options.find((option) => option.value === values[0])
        if (next) onValueChange(next.value)
      }}
      spacing={0.5}
      className={segmentGroupClassName}
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <ToggleGroupItem
            key={option.value}
            value={option.value}
            className={cn(segmentItemClassName, 'aria-pressed:bg-card', active && segmentActiveClassName)}
          >
            {option.label}
            {option.count === undefined ? null : <SegmentCount value={option.count} active={active} />}
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}

export function SegmentedLinks({
  label,
  items,
}: {
  label: string
  items: { to: string; label: string; active: boolean; count?: number }[]
}) {
  return (
    <nav aria-label={label} className={segmentGroupClassName}>
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          aria-current={item.active ? 'page' : undefined}
          className={cn(
            segmentItemClassName,
            'focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
            item.active && segmentActiveClassName,
          )}
        >
          {item.label}
          {item.count === undefined ? null : <SegmentCount value={item.count} active={item.active} />}
        </Link>
      ))}
    </nav>
  )
}

export function ToolbarSelect<T extends string>({
  label,
  value,
  options,
  onValueChange,
  changed = false,
}: {
  label: string
  value: T
  options: { value: T; label: string }[]
  onValueChange: (value: T) => void
  changed?: boolean
}) {
  return (
    <Select
      items={options}
      value={value}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next)
        if (option) onValueChange(option.value)
      }}
    >
      <SelectTrigger
        aria-label={label}
        className={cn(
          'h-[34px] w-fit shrink-0 gap-1.5 rounded-[10px] border-0 bg-card pr-2.5 pl-3 ring-1 ring-input ring-inset hover:ring-primary/40 data-[size=default]:h-[34px]',
          changed && 'bg-accent/60 ring-primary/40',
        )}
      >
        <span className="text-muted-foreground">{label}</span>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}
