import type { StorageScan } from '@shared/types/library'
import { DRIVE_REAUTHORIZATION_MESSAGE, type StorageSummary } from '@shared/types/storage'
import { Folder, LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { AdminGlyph, GlyphTile, STORAGE_GLYPHS } from '@/features/admin/admin-glyphs'
import { DotLabel, isRecentDay, spokenDay } from '@/features/admin/admin-ui'
import { plainFolderPath } from '@/features/admin/storage-presets'
import { isScanning } from '@/shared/lib/hooks/use-storage-queries'
import { cn } from '@/shared/lib/utils'
import { Popover, PopoverContent, PopoverTrigger } from '@/shared/ui/popover'

type Translate = (key: string, options?: Record<string, unknown>) => string

export interface StorageState {
  tone: 'ok' | 'warn' | 'off' | 'busy'
  label: string
}

export function needsAuthorization(item: StorageSummary): boolean {
  return item.healthStatus === 'offline' && item.healthMessage === DRIVE_REAUTHORIZATION_MESSAGE
}

function connectionState(item: StorageSummary, t: Translate): StorageState {
  if (needsAuthorization(item)) return { tone: 'warn', label: t('storageDriveNeedsAuthorization') }
  if (item.healthStatus === 'offline') return { tone: 'warn', label: t('storageUnreachable') }
  if (item.healthStatus === 'online') return { tone: 'ok', label: t('storageHealthy') }
  return { tone: 'off', label: t('storageNotChecked') }
}

export function scanningLabel(scan: StorageScan | undefined, t: Translate): string {
  if (scan?.cancelRequested) return t('storageScanStopping')
  const waiting = !scan || (scan.status === 'queued' && !scan.processedCount && !scan.foldersVisited)
  return t(waiting ? 'storageScanQueued' : 'storageScanRunning')
}

export function storageState(
  {
    item,
    scan,
    starting,
    checking,
  }: { item: StorageSummary; scan: StorageScan | undefined; starting: boolean; checking: boolean },
  t: Translate,
): StorageState {
  if (checking) return { tone: 'busy', label: t('storageChecking') }
  if (scan && isScanning(scan)) return { tone: 'busy', label: scanningLabel(scan, t) }
  if (starting) return { tone: 'busy', label: scanningLabel(undefined, t) }
  if (!item.isEnabled) return { tone: 'off', label: t('disabled') }
  if (item.healthStatus !== 'offline' && scan?.status === 'failed')
    return { tone: 'warn', label: t('storageScanBroken') }
  return connectionState(item, t)
}

export function StorageStateLabel({ state }: { state: StorageState }) {
  if (state.tone !== 'busy') return <DotLabel tone={state.tone}>{state.label}</DotLabel>
  return (
    <span className="inline-flex items-center gap-[7px] text-[13px] text-ink-2">
      <LoaderCircle className="size-3 text-in-flight motion-safe:animate-spin" aria-hidden="true" />
      {state.label}
    </span>
  )
}

export function scanDay(scan: StorageScan, t: Translate, language: string): string {
  const at = scan.finishedAt ?? scan.createdAt
  return t(isRecentDay(at) ? 'storageScannedOn' : 'storageScannedLast', { day: spokenDay(at, t, language) })
}

export function storageMatchHref(storageId: string): string {
  return `/admin/storages?match=1&storage=${storageId}`
}

export function storagePath(item: StorageSummary): string {
  return `/${plainFolderPath(item.kind === 'google_drive' ? item.folderPath : item.prefix)}`
}

export function StoragePath({ item, className }: { item: StorageSummary; className?: string }) {
  const path = storagePath(item)
  return (
    <span className={cn('flex min-w-0 items-center gap-2 text-[13px] text-ink-2', className)}>
      <Folder className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.8} aria-hidden="true" />
      <bdi className="truncate" translate="no" title={path}>
        {path}
      </bdi>
    </span>
  )
}

const TIER_LABELS: Record<string, string> = {
  svip: 'storageTierSvip',
  vip: 'storageTierVip',
  free: 'storageTierFree',
}

const badgeClass = 'shrink-0 rounded-[5px] px-1.5 py-1 font-semibold text-[11px] leading-none'

export function StorageBadges({ item, tier }: { item: StorageSummary; tier?: string | null }) {
  const { t } = useTranslation()
  const plan = tier?.trim()
  const lowResolution = item.kind === 'quark' && plan?.toLowerCase() === 'free'
  const planLabel = plan ? TIER_LABELS[plan.toLowerCase()] : undefined
  return (
    <>
      {item.isDefault ? <span className={cn(badgeClass, 'bg-ink text-ground')}>{t('storageDefault')}</span> : null}
      {plan && lowResolution ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={100}
            className={cn(badgeClass, 'cursor-help bg-in-flight/15 text-in-flight')}
          >
            {planLabel ? t(planLabel) : plan}
          </PopoverTrigger>
          <PopoverContent side="top" sideOffset={6} className="w-auto px-3 py-2 text-[13px]">
            {t('storageQuarkFreePlaybackNotice')}
          </PopoverContent>
        </Popover>
      ) : plan ? (
        <span className={cn(badgeClass, 'bg-glass-hover text-ink-2')}>{planLabel ? t(planLabel) : plan}</span>
      ) : null}
    </>
  )
}

export function StorageLogo({ kind }: { kind: StorageSummary['kind'] }) {
  const glyph = STORAGE_GLYPHS[kind]
  if (glyph === 'bucket') return <GlyphTile name={glyph} />
  return <AdminGlyph name={glyph} className="size-11 rounded-xl" />
}
