import type { StorageScan, StorageUsage } from '@shared/types/library'
import type { StorageSummary } from '@shared/types/storage'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { AdminGlyph } from '@/features/admin/admin-glyphs'
import {
  adminButtonClass,
  adminCardClass,
  CapacityBar,
  CapacityLegend,
  storageCapacity,
} from '@/features/admin/admin-ui'
import {
  needsAuthorization,
  StorageBadges,
  StorageLogo,
  StoragePath,
  StorageStateLabel,
  scanDay,
  storageMatchHref,
  storageState,
} from '@/features/admin/storage-state'
import { formatSize } from '@/shared/lib/format-size'
import { isScanning } from '@/shared/lib/hooks/use-storage-queries'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { Skeleton } from '@/shared/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/shared/ui/tooltip'

export interface StorageRow {
  item: StorageSummary
  usage: StorageUsage | undefined
  scan: StorageScan | undefined
  unidentified: number
  starting: boolean
  checking: boolean
}

export interface StorageActions {
  onScan: (item: StorageSummary, mode?: StorageScan['mode']) => void
  onShowScan: (item: StorageSummary) => void
  onCheck: (item: StorageSummary) => void
  onChooseLine: (item: StorageSummary, upload?: boolean) => void
  onEdit: (item: StorageSummary) => void
}

export function StorageCards({
  rows,
  loadingUsage,
  actions,
}: {
  rows: StorageRow[]
  loadingUsage: boolean
  actions: StorageActions
}) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-4">
      {rows.map((row) => (
        <StorageCard key={row.item.id} row={row} loadingUsage={loadingUsage} actions={actions} />
      ))}
    </div>
  )
}

function StorageCard({
  row,
  loadingUsage,
  actions,
}: {
  row: StorageRow
  loadingUsage: boolean
  actions: StorageActions
}) {
  const { t } = useTranslation()
  const { item, usage, scan } = row
  const account = usage?.account?.name?.trim()
  const tier = usage?.account?.tier
  const scanning = row.starting || Boolean(scan && isScanning(scan))
  return (
    <article
      aria-label={item.name}
      className={cn(adminCardClass, 'flex min-w-0 flex-col p-0', !item.isEnabled && 'opacity-60')}
    >
      <div className="flex flex-1 flex-col p-5">
        <div className="flex h-11 items-center gap-3.5">
          <StorageLogo kind={item.kind} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="truncate font-bold text-[17px] text-ink">{item.name}</h3>
              <StorageBadges item={item} tier={tier} />
            </div>
            {account ? <p className="mt-0.5 truncate text-[13px] text-ink-3">{account}</p> : null}
          </div>
          <StorageMenu row={row} scanning={scanning} actions={actions} />
        </div>
        <div className="mt-6 mb-5">
          {loadingUsage ? <Skeleton className="h-[74px] rounded-lg" /> : <CardCapacity usage={usage} />}
        </div>
        <div className="mt-auto flex h-7 items-center justify-between gap-3">
          <StoragePath item={item} />
          <PlaybackLineIcon item={item} onChooseLine={() => actions.onChooseLine(item)} />
        </div>
      </div>
      <div className="flex min-h-[68px] items-center justify-between gap-3 border-line border-t py-3 pr-4 pl-5">
        <div className="flex min-w-0 flex-col items-start gap-0.5" aria-live="polite">
          <StorageStateLabel state={storageState(row, t)} />
          <CardNote row={row} scanning={scanning} onEdit={() => actions.onEdit(item)} />
        </div>
        {scanning ? (
          <button
            type="button"
            className={adminButtonClass}
            disabled={row.starting}
            onClick={() => actions.onShowScan(item)}
          >
            {t('storageScanProgress')}
          </button>
        ) : (
          <button
            type="button"
            disabled={!item.isEnabled}
            onClick={() => actions.onScan(item)}
            className={adminButtonClass}
          >
            {t('storageScan')}
          </button>
        )}
      </div>
    </article>
  )
}

function PlaybackLineIcon({ item, onChooseLine }: { item: StorageSummary; onChooseLine: () => void }) {
  const { t } = useTranslation()
  const line = t(`playbackLine_${item.playbackRoute ?? 'direct'}`)
  const glyph = item.playbackRoute && item.playbackRoute !== 'direct' ? 'relay' : 'direct'
  const className = 'grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-2'
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          item.playbackRoute ? (
            <button
              type="button"
              aria-label={`${t('playbackLine')}: ${line}`}
              disabled={!item.isEnabled}
              onClick={onChooseLine}
              className={cn(className, 'transition-colors hover:bg-glass-hover hover:text-ink')}
            />
          ) : (
            <span role="img" aria-label={`${t('playbackLine')}: ${line}`} className={className} />
          )
        }
      >
        <AdminGlyph name={glyph} />
      </TooltipTrigger>
      <TooltipContent>{line}</TooltipContent>
    </Tooltip>
  )
}

function StorageMenu({ row, scanning, actions }: { row: StorageRow; scanning: boolean; actions: StorageActions }) {
  const { t } = useTranslation()
  const { item, scan } = row
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t('storageMore', { name: item.name })}
            className="-mr-2 grid size-9 shrink-0 place-items-center self-start rounded-[9px] text-ink-3 transition-colors hover:bg-glass-hover hover:text-ink aria-expanded:bg-glass-hover aria-expanded:text-ink"
          >
            <AdminGlyph name="more" />
          </button>
        }
      />
      <DropdownMenuContent align="end" sideOffset={6} className="w-auto min-w-[128px] rounded-xl p-1.5">
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={() => actions.onEdit(item)}>{t('editStorage')}</DropdownMenuItem>
          {item.playbackRoute ? (
            <DropdownMenuItem disabled={!item.isEnabled} onClick={() => actions.onChooseLine(item)}>
              {t('playbackLine')}
            </DropdownMenuItem>
          ) : null}
          {item.uploadRoute ? (
            <DropdownMenuItem disabled={!item.isEnabled} onClick={() => actions.onChooseLine(item, true)}>
              {t('uploadLine')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem disabled={row.checking} onClick={() => actions.onCheck(item)}>
            {t('checkConnection')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {scan && !scanning ? (
            <DropdownMenuItem onClick={() => actions.onShowScan(item)}>{t('storageScanDetails')}</DropdownMenuItem>
          ) : null}
          <DropdownMenuItem disabled={!item.isEnabled || scanning} onClick={() => actions.onScan(item, 'full')}>
            {t('storageScanFull')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function CardCapacity({ usage }: { usage: StorageUsage | undefined }) {
  const { t } = useTranslation()
  const capacity = storageCapacity(usage)
  const total = capacity.totalBytes
  const unknown = total === null && capacity.usedBytes === 0
  const [used, unit] = formatSize(capacity.usedBytes).split(' ')
  return (
    <>
      <div className="flex items-baseline justify-between gap-3 tabular-nums">
        {unknown ? (
          <span className="text-[15px] text-ink-3 leading-[30px]">{t('capacityUnknown')}</span>
        ) : (
          <span className="text-[13px] text-ink-3">
            <b className="font-bold text-[24px] text-ink leading-[30px] tracking-[-0.02em]">{used}</b>{' '}
            <span className="font-semibold text-ink-2">{unit}</span>
            {total === null ? null : ` / ${formatSize(total)}`}
          </span>
        )}
        {total === null || capacity.freeBytes === null ? null : (
          <span className={cn('shrink-0 text-[13px]', capacity.nearlyFull ? 'text-in-flight' : 'text-ink-2')}>
            {capacity.overQuota
              ? t('capacityOver')
              : capacity.nearlyFull
                ? t('storageNearlyFull')
                : t('capacityFree', { free: formatSize(capacity.freeBytes) })}
          </span>
        )}
      </div>
      <CapacityBar usage={usage} className="mt-2.5 h-2" />
      <CapacityLegend usage={usage} />
    </>
  )
}

const noteActionClass =
  'max-w-full truncate font-semibold text-[12px] text-ink underline decoration-ink-3 underline-offset-4 hover:decoration-ink'

function CardNote({ row, scanning, onEdit }: { row: StorageRow; scanning: boolean; onEdit: () => void }) {
  const { t, i18n } = useTranslation()
  const { item, scan, unidentified } = row
  const className = 'max-w-full truncate text-[12px] text-ink-3 tabular-nums'
  if (scanning) {
    const count = scan && isScanning(scan) ? (scan.processedCount ?? 0) : 0
    return (
      <span className={className}>
        {t('storageScanProcessedFiles', { count, number: count.toLocaleString(i18n.language) })}
      </span>
    )
  }
  if (needsAuthorization(item)) {
    return (
      <button type="button" className={noteActionClass} onClick={onEdit}>
        {t('storageReauthorize')}
      </button>
    )
  }
  if (unidentified > 0) {
    return (
      <Link to={storageMatchHref(item.id)} className={noteActionClass}>
        {t('storageUnidentified', { count: unidentified })}
      </Link>
    )
  }
  const problem =
    item.healthStatus === 'offline' ? item.healthMessage : scan?.status === 'failed' ? scan.lastError : null
  if (problem) {
    return (
      <span className={className} title={problem}>
        {problem}
      </span>
    )
  }
  return <span className={className}>{scan ? scanDay(scan, t, i18n.language) : t('storageNeverScanned')}</span>
}
