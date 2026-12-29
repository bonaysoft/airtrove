import type { StorageScan } from '@shared/types/library'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminButtonClass } from '@/features/admin/admin-ui'
import { StorageStateLabel, scanDay, scanningLabel } from '@/features/admin/storage-state'
import { cancelStorageScan } from '@/shared/api'
import { isScanning } from '@/shared/lib/hooks/use-storage-queries'
import { formatClock } from '@/shared/lib/players'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'

export function StorageScanDialog({
  name,
  scan,
  onOpenChange,
}: {
  name: string
  scan: StorageScan
  onOpenChange: (open: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const active = isScanning(scan)
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('storageScanDialogTitle', { name })}</DialogTitle>
          <DialogDescription render={<div />}>
            {active ? (
              <StorageStateLabel state={{ tone: 'busy', label: scanningLabel(scan, t) }} />
            ) : (
              <>
                {scanDay(scan, t, i18n.language)}
                {' · '}
                <ScanOutcome scan={scan} />
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <ScanCounts scan={scan} />
        {active ? <CancelScan key={scan.id} scan={scan} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function ScanOutcome({ scan }: { scan: StorageScan }) {
  const { t, i18n } = useTranslation()
  const changes = (
    [
      ['storageScanAdded', scan.addedCount],
      ['storageScanUpdated', scan.updatedCount],
      ['storageScanRemoved', scan.removedCount ?? 0],
      ['storageScanUnidentified', scan.unidentifiedCount],
      ['storageScanErrors', scan.failedCount],
    ] as const
  )
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${t(label)} ${value.toLocaleString(i18n.language)}`)
  const ended =
    scan.status === 'failed' ? t('storageScanBroken') : scan.status === 'cancelled' ? t('storageScanCancelled') : null
  const quiet = scan.status === 'completed' && changes.length === 0 ? t('storageScanNoChanges') : null
  return (
    <>
      <span className={cn('tabular-nums', scan.status === 'failed' && 'text-in-flight')}>
        {[ended, quiet, ...changes].filter(Boolean).join(' · ')}
      </span>
      {scan.lastError ? <span className="mt-0.5 block [overflow-wrap:anywhere]">{scan.lastError}</span> : null}
    </>
  )
}

function ScanElapsed({ scan }: { scan: StorageScan }) {
  const { t } = useTranslation()
  const [now, setNow] = useState(Date.now)
  const active = isScanning(scan)
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  const end = scan.finishedAt ? Date.parse(scan.finishedAt) : active ? now : null
  if (end === null) return null
  return (
    <span className="tabular-nums">
      {t('storageScanElapsed', { time: formatClock((end - Date.parse(scan.createdAt)) / 1000) })}
    </span>
  )
}

function CancelScan({ scan }: { scan: StorageScan }) {
  const { t } = useTranslation()
  const hint = useId()
  const client = useQueryClient()
  const cancel = useMutation({
    mutationFn: cancelStorageScan,
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.storageScans }),
  })
  const stopping = scan.cancelRequested || cancel.isPending || cancel.isSuccess
  return (
    <div className="flex flex-wrap items-center justify-end gap-3">
      <small id={hint} className="min-w-0 flex-1 basis-56 text-[12px] text-ink-3">
        {t('storageScanCancelHint')}
      </small>
      <button
        type="button"
        className={adminButtonClass}
        aria-describedby={hint}
        disabled={stopping}
        onClick={() => cancel.mutate(scan.id)}
      >
        {stopping ? t('storageScanCancelling') : t('storageScanCancel')}
      </button>
      {cancel.isError ? (
        <span role="alert" className="w-full text-[13px] text-danger">
          {t('storageScanCancelFailed')}
        </span>
      ) : null}
    </div>
  )
}

function ScanCounts({ scan, className }: { scan: StorageScan; className?: string }) {
  const { t, i18n } = useTranslation()
  const metrics = [
    ['storageScanProcessed', scan.processedCount],
    ['storageScanSkipped', scan.skippedCount],
    ['storageScanAdded', scan.addedCount],
    ['storageScanUpdated', scan.updatedCount],
    ['storageScanUnidentified', scan.unidentifiedCount],
    ['storageScanErrors', scan.failedCount],
    ['storageScanRemoved', scan.removedCount],
    ['storageScanVisited', scan.foldersVisited],
    ['storageScanPending', scan.pendingFolders],
  ] as const
  const how = [
    scan.mode ? t(scan.mode === 'full' ? 'storageScanFull' : 'storageScanIncremental') : null,
    scan.strategy ? t(scan.strategy === 'changes' ? 'storageScanChanges' : 'storageScanListing') : null,
  ].filter((part): part is string => part !== null)
  return (
    <div className={cn('grid gap-4 text-[13px] text-ink-3', className)}>
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-x-4 gap-y-3">
        {metrics.map(([label, value]) =>
          value === undefined ? null : (
            <div key={label}>
              <dt className="text-[12px]">{t(label)}</dt>
              <dd
                className={cn(
                  'font-semibold text-[15px] text-ink tabular-nums',
                  value === 0 && 'text-ink-3',
                  label === 'storageScanErrors' && value > 0 && 'text-danger',
                )}
              >
                {value.toLocaleString(i18n.language)}
              </dd>
            </div>
          ),
        )}
      </dl>
      {scan.currentFolder ? (
        <p className="[overflow-wrap:anywhere]">
          {t('storageScanLastFolder')}{' '}
          <bdi className="text-ink-2" translate="no">
            {scan.currentFolder}
          </bdi>
        </p>
      ) : null}
      <p className="flex flex-wrap gap-x-3">
        {how.map((part) => (
          <span key={part}>{part}</span>
        ))}
        <ScanElapsed scan={scan} />
      </p>
    </div>
  )
}
