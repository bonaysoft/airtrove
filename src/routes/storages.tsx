import type { StorageScan, StorageUsage } from '@shared/types/library'
import { DRIVE_REAUTHORIZATION_MESSAGE, type StorageHealth, type StorageSummary } from '@shared/types/storage'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { AddStorageWizard } from '@/features/admin/add-storage-wizard'
import { AdminGlyph, GlyphTile, STORAGE_GLYPHS } from '@/features/admin/admin-glyphs'
import {
  AdminBar,
  AdminMain,
  AdminSection,
  adminButtonClass,
  adminButtonLightClass,
  adminCardClass,
  CapacityBar,
  CapacityLegend,
  DotLabel,
  fromNow,
  isRecentDay,
  spokenDay,
  storageCapacity,
} from '@/features/admin/admin-ui'
import { CookieCloudSheet, CookieCloudTrigger } from '@/features/admin/cookie-cloud-sheet'
import { EditStorageSheet } from '@/features/admin/edit-storage-sheet'
import { PlaybackLineDialog } from '@/features/admin/playback-line-dialog'
import { StorageRoutingTab } from '@/features/admin/storage-routing-tab'
import { useProGate } from '@/features/license/pro-gate'
import { StorageScanProgress } from '@/features/storage-scans'
import { StorageMatchWorkspace } from '@/routes/storage-match'
import { checkStorageHealth, createStorageScan } from '@/shared/api'
import { formatSize, formatSizeLike } from '@/shared/lib/format-size'
import {
  isScanning,
  useCookieCloud,
  useStorageScans,
  useStorages,
  useStorageUsage,
  useUnidentifiedCounts,
} from '@/shared/lib/hooks/use-storage-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { Skeleton } from '@/shared/ui/skeleton'

export function StoragesPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const storages = useStorages()
  const gate = useProGate()
  const items = storages.data ?? []
  const loading = storages.isLoading
  const [createOpen, setCreateOpen] = useState(false)
  const [cookieCloudOpen, setCookieCloudOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editStorage, setEditStorage] = useState<StorageSummary | null>(null)
  const [lineStorage, setLineStorage] = useState<StorageSummary | null>(null)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [searchParams] = useSearchParams()
  const matching = searchParams.get('match') === '1'
  const tab = searchParams.get('tab') === 'routing' ? 'routing' : 'storages'
  const usage = useStorageUsage()
  const cookieCloud = useCookieCloud()
  const scans = useStorageScans()
  const unidentified = useUnidentifiedCounts()
  const editingUsage = editStorage
    ? usage.data?.storages.find((report) => report.storageId === editStorage.id)
    : undefined
  const editingHoldsFiles = !editingUsage || Object.values(editingUsage.byKind).some((bytes) => bytes > 0)

  const startScan = useMutation({
    mutationFn: createStorageScan,
    onSuccess: async (scan) => {
      queryClient.setQueryData<StorageScan[]>(queryKeys.storageScans, (current = []) => [
        scan,
        ...current.filter((item) => item.id !== scan.id),
      ])
      await queryClient.invalidateQueries({ queryKey: queryKeys.storageScans })
      toast.success(t('storageScanStarted'))
    },
  })

  useEffect(() => {
    if (storages.error) {
      toast.error(storages.error instanceof Error ? storages.error.message : t('storagesLoadFailed'))
    }
  }, [storages.error, t])

  function handleCreated(item: StorageSummary) {
    queryClient.setQueryData<StorageSummary[]>(queryKeys.storages, (current = []) => {
      const exists = current.some((entry) => entry.id === item.id)
      const next = exists
        ? current.map((entry) =>
            entry.id === item.id ? item : item.isDefault ? { ...entry, isDefault: false } : entry,
          )
        : [...current.map((entry) => (item.isDefault ? { ...entry, isDefault: false } : entry)), item]
      return next
    })
    void queryClient.invalidateQueries({ queryKey: queryKeys.storages })
    void queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage })
  }

  function handleUpdated(item: StorageSummary) {
    queryClient.setQueryData<StorageSummary[]>(queryKeys.storages, (current = []) =>
      current.map((entry) => (entry.id === item.id ? item : item.isDefault ? { ...entry, isDefault: false } : entry)),
    )
    void queryClient.invalidateQueries({ queryKey: queryKeys.storages })
    void queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage })
    void queryClient.invalidateQueries({ queryKey: queryKeys.storageRouting })
  }

  function handleDeleted(storageId: string) {
    queryClient.setQueryData<StorageSummary[]>(queryKeys.storages, (current = []) =>
      current.filter((item) => item.id !== storageId),
    )
    setEditStorage(null)
    void queryClient.invalidateQueries({ queryKey: queryKeys.storageRouting })
  }

  function applyHealth(id: string, payload: StorageHealth) {
    queryClient.setQueryData<StorageSummary[]>(queryKeys.storages, (current = []) =>
      current.map((item) =>
        item.id === id
          ? {
              ...item,
              healthStatus: payload.status,
              healthMessage: payload.message,
              healthCheckedAt: payload.checkedAt,
            }
          : item,
      ),
    )
  }

  async function handleHealthCheck(id: string) {
    setCheckingId(id)
    try {
      const payload = await checkStorageHealth(id)
      applyHealth(id, payload)
      toast.success(t('storageHealthChecked'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('storageHealthCheckFailed'))
    } finally {
      setCheckingId(null)
    }
  }

  function openEdit(item: StorageSummary) {
    setEditStorage(item)
    setEditOpen(true)
  }

  function openCreate() {
    if (!gate.allowsMore('storages')) return
    setCreateOpen(true)
  }

  if (matching) return <StorageMatchWorkspace storages={items} />

  return (
    <>
      <AdminBar
        title={t('navAdminStorages')}
        tabs={[
          { label: t('storagesTabList'), to: '?tab=storages', current: tab === 'storages' },
          { label: t('storagesTabRouting'), to: '?tab=routing', current: tab === 'routing' },
        ]}
      />
      {gate.dialog}
      <AdminMain>
        <AddStorageWizard
          open={createOpen}
          existingCount={items.length}
          existingStorages={items}
          onOpenChange={setCreateOpen}
          onCreated={handleCreated}
          onScanCreated={(storage) => startScan.mutate({ storageId: storage.id })}
          onEditCreated={(storage) => openEdit(storage)}
          onCreateError={(error) => {
            if (!gate.explains(error)) return false
            setCreateOpen(false)
            return true
          }}
        />

        <EditStorageSheet
          storage={editStorage}
          existingStorages={items}
          cookieCloud={cookieCloud.data}
          onOpenCookieCloud={() => setCookieCloudOpen(true)}
          open={editOpen}
          onOpenChange={setEditOpen}
          holdsFiles={editingHoldsFiles}
          onUpdated={handleUpdated}
          onDeleted={handleDeleted}
          onHealthChecked={applyHealth}
        />

        {lineStorage ? (
          <PlaybackLineDialog
            storage={lineStorage}
            onOpenChange={(open) => {
              if (!open) setLineStorage(null)
            }}
            onUpdated={handleUpdated}
          />
        ) : null}

        <CookieCloudSheet open={cookieCloudOpen} summary={cookieCloud.data} onOpenChange={setCookieCloudOpen} />

        {tab === 'routing' ? (
          <StorageRoutingTab storages={items} loadingStorages={loading} />
        ) : (
          <AdminSection
            title={t('storages')}
            actions={
              <>
                <CookieCloudTrigger summary={cookieCloud.data} onClick={() => setCookieCloudOpen(true)} />
                {items.length > 0 ? (
                  <button type="button" className={adminButtonLightClass} onClick={openCreate}>
                    <AdminGlyph name="plus" />
                    {t('addStorage')}
                  </button>
                ) : null}
              </>
            }
          >
            {loading ? (
              <Skeleton className="h-[220px] rounded-2xl" />
            ) : items.length === 0 ? (
              <div className={cn(adminCardClass, 'flex flex-col items-start gap-3 sm:flex-row sm:items-center')}>
                <GlyphTile name="db" />
                <div className="min-w-0 flex-1">
                  <b className="block font-semibold text-[16px] text-ink">{t('noStorages')}</b>
                  <p className="mt-1 text-[13px] text-ink-3 leading-normal">{t('noStoragesDescription')}</p>
                </div>
                <button type="button" className={adminButtonLightClass} onClick={openCreate}>
                  <AdminGlyph name="plus" />
                  {t('addStorage')}
                </button>
              </div>
            ) : (
              <div className="grid gap-3.5">
                {items.map((item) => (
                  <StorageCard
                    key={item.id}
                    item={item}
                    usage={usage.data?.storages.find((report) => report.storageId === item.id)}
                    scan={scans.data?.find((scan) => scan.storageId === item.id)}
                    unidentified={unidentified.data?.[item.id] ?? 0}
                    checking={checkingId === item.id}
                    starting={startScan.isPending && startScan.variables.storageId === item.id}
                    startFailed={startScan.isError && startScan.variables.storageId === item.id}
                    onCheck={() => void handleHealthCheck(item.id)}
                    onEdit={() => openEdit(item)}
                    onChooseLine={() => setLineStorage(item)}
                    onScan={(mode) => startScan.mutate({ storageId: item.id, mode })}
                  />
                ))}
              </div>
            )}
          </AdminSection>
        )}
      </AdminMain>
    </>
  )
}

function StorageCard({
  item,
  usage,
  scan,
  unidentified,
  checking,
  starting,
  startFailed,
  onCheck,
  onEdit,
  onChooseLine,
  onScan,
}: {
  item: StorageSummary
  usage: StorageUsage | undefined
  scan: StorageScan | undefined
  unidentified: number
  checking: boolean
  starting: boolean
  startFailed: boolean
  onCheck: () => void
  onEdit: () => void
  onChooseLine: () => void
  onScan: (mode?: StorageScan['mode']) => void
}) {
  const { t, i18n } = useTranslation()
  const capacity = storageCapacity(usage)
  const scanning = starting || (scan && isScanning(scan))
  const quarkFreePlaybackLimited = item.kind === 'quark' && usage?.account?.tier?.trim().toLowerCase() === 'free'
  return (
    <article aria-label={item.name} className={cn(adminCardClass, 'min-w-0', !item.isEnabled && 'opacity-70')}>
      <div className="flex flex-wrap items-center gap-3.5">
        <GlyphTile name={STORAGE_GLYPHS[item.kind]} />
        <div className="min-w-0 flex-auto basis-36">
          <div className="flex flex-wrap items-center gap-2">
            <b className="truncate font-semibold text-[17px] text-ink">{item.name}</b>
            {usage?.account?.tier ? <StorageTierBadge tier={usage.account.tier} /> : null}
          </div>
          <small className="mt-[3px] block truncate text-[13px] text-ink-3">
            {storageSubtitle(item, t, usage?.account?.name)}
          </small>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {capacity.nearlyFull ? (
            <DotLabel tone="warn">{t('storageNearlyFull')}</DotLabel>
          ) : (
            <StorageHealthBadge item={item} checking={checking} language={i18n.language} />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button type="button" aria-label={t('storageMore', { name: item.name })} className={adminButtonClass}>
                  <AdminGlyph name="more" />
                </button>
              }
            />
            <DropdownMenuContent align="end" sideOffset={6} className="w-[180px] rounded-xl p-1.5">
              <DropdownMenuGroup>
                <DropdownMenuItem disabled={!item.isEnabled || scanning} onClick={() => onScan('full')}>
                  <AdminGlyph name="db" />
                  {t('storageScanFull')}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={checking} onClick={onCheck}>
                  <AdminGlyph name="refresh" />
                  {t('checkConnection')}
                </DropdownMenuItem>
                {item.playbackRoute ? (
                  <DropdownMenuItem disabled={!item.isEnabled} onClick={onChooseLine}>
                    <AdminGlyph name="play" />
                    {t('playbackLine')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onClick={onEdit}>
                  <AdminGlyph name="edit" />
                  {t('editStorage')}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {quarkFreePlaybackLimited ? (
        <p
          role="status"
          className="mt-3 flex gap-2 rounded-[10px] bg-glass p-3 text-[13px] text-in-flight leading-normal"
        >
          <AdminGlyph name="alert" className="mt-0.5 shrink-0" />
          <span>{t('storageQuarkFreePlaybackNotice')}</span>
        </p>
      ) : null}
      <CapacityBar usage={usage} className="mt-[18px]" />
      <div className="mt-2 flex flex-wrap justify-between gap-x-4 text-[13px] text-ink-2 tabular-nums">
        <span className={cn(capacity.nearlyFull && 'text-in-flight')}>
          {capacity.nearlyFull && capacity.ratio !== null && capacity.totalBytes !== null
            ? t('capacityUsedPercent', {
                used: formatSizeLike(capacity.usedBytes, capacity.totalBytes),
                percent: Math.round(capacity.ratio * 100),
              })
            : t('capacityUsed', {
                used:
                  capacity.totalBytes === null
                    ? formatSize(capacity.usedBytes)
                    : formatSizeLike(capacity.usedBytes, capacity.totalBytes),
              })}
        </span>
        <span>
          {capacity.totalBytes === null || capacity.freeBytes === null
            ? t('capacityNoQuota')
            : t('capacityTotalFree', {
                total: formatSize(capacity.totalBytes),
                free: formatSize(capacity.freeBytes),
              })}
        </span>
      </div>
      <CapacityLegend usage={usage} sizes />
      <div className="mt-4 flex flex-wrap items-center gap-3.5 border-line border-t pt-3.5 text-[13px] text-ink-3">
        <AdminGlyph name={unidentified > 0 || scan?.status === 'failed' ? 'alert' : 'refresh'} />
        <span aria-live="polite" className="min-w-0 flex-auto basis-40 [overflow-wrap:anywhere]">
          {scan ? scanLine(scan, unidentified, t, i18n.language) : t('storageNeverScanned')}
          {unidentified > 0 && !scanning ? (
            <>
              {' · '}
              <b className="font-semibold text-ink">{t('storageUnidentified', { count: unidentified })}</b>
            </>
          ) : null}
        </span>
        <span className="ml-auto flex flex-wrap gap-2">
          {unidentified > 0 ? (
            <Link to={`/admin/storages?match=1&storage=${item.id}`} className={adminButtonLightClass}>
              {t('storageGoMatch')}
            </Link>
          ) : null}
          <button
            type="button"
            className={adminButtonClass}
            disabled={!item.isEnabled || scanning}
            onClick={() => onScan()}
            title={scanning ? undefined : t('storageScanIncremental')}
          >
            {scanning ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : null}
            {scanning ? t('storageScanning') : t('storageScan')}
          </button>
        </span>
      </div>
      {startFailed ? (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t('storageScanFailed')}
        </p>
      ) : null}
      {scan ? <StorageScanProgress key={scan.id} scan={scan} /> : null}
    </article>
  )
}

function StorageTierBadge({ tier }: { tier: string }) {
  const { t } = useTranslation()
  const normalized = tier.toLowerCase()
  const label =
    normalized === 'svip'
      ? t('storageTierSvip')
      : normalized === 'vip'
        ? t('storageTierVip')
        : normalized === 'free'
          ? t('storageTierFree')
          : tier
  const paid = normalized === 'svip' || normalized === 'vip' || (normalized !== 'free' && tier.length > 0)
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 font-medium text-[11px] leading-none',
        paid ? 'border-ready/30 bg-ready/10 text-ready' : 'border-line bg-glass text-ink-3',
      )}
    >
      {label}
    </span>
  )
}

function storageSubtitle(item: StorageSummary, t: (key: string) => string, accountName?: string | null): string {
  const location = item.kind === 'google_drive' ? item.folderPath : item.prefix
  const parts: string[] = []
  if (accountName?.trim()) parts.push(accountName.trim())
  parts.push(location ? `/${location.replace(/^\/+|\/+$/gu, '')}` : '/')
  if (item.isDefault) parts.push(t('storageDefaultRole'))
  if (!item.isEnabled) parts.push(t('disabled'))
  return parts.join(' · ')
}

function StorageHealthBadge({
  item,
  checking,
  language,
}: {
  item: StorageSummary
  checking: boolean
  language: string
}) {
  const { t } = useTranslation()
  if (checking) return <DotLabel tone="off">{t('storageChecking')}</DotLabel>
  const when = item.healthCheckedAt ? fromNow(item.healthCheckedAt, language) : null
  if (item.healthStatus === 'online') {
    return <DotLabel tone="ok">{when ? t('storageHealthyAt', { when }) : t('storageHealthy')}</DotLabel>
  }
  if (item.healthStatus === 'offline') {
    if (item.healthMessage === DRIVE_REAUTHORIZATION_MESSAGE)
      return <DotLabel tone="warn">{t('storageDriveNeedsAuthorization')}</DotLabel>
    return (
      <span title={item.healthMessage ?? undefined}>
        <DotLabel tone="warn">{when ? t('storageUnreachableAt', { when }) : t('storageUnreachable')}</DotLabel>
      </span>
    )
  }
  return <DotLabel tone="off">{t('storageNotChecked')}</DotLabel>
}

function scanLine(
  scan: StorageScan,
  unidentified: number,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): string {
  if (isScanning(scan)) {
    if (scan.cancelRequested) return t('storageScanStopping')
    const waiting = scan.status === 'queued' && !scan.processedCount && !scan.foldersVisited
    return t(waiting ? 'storageScanQueued' : 'storageScanRunning')
  }
  const at = scan.finishedAt ?? scan.createdAt
  const when = isRecentDay(at)
    ? t('storageScannedOn', { day: spokenDay(at, t, language) })
    : t('storageScannedLast', { day: spokenDay(at, t, language) })
  if (scan.status === 'cancelled') return t('storageScanCancelled', { when })
  if (scan.status === 'failed') return t('storageScanFailedLine', { when, error: scan.lastError ?? '' })
  const count = scan.addedCount + scan.updatedCount
  const line = t('storageScanDoneLine', { when, count, number: count.toLocaleString(language) })
  return unidentified === 0 && scan.unidentifiedCount === 0 && scan.failedCount === 0 && count > 0
    ? `${line} · ${t('storageAllIdentified')}`
    : line
}
