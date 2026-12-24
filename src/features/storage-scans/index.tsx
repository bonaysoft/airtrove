import type { StorageScan } from '@shared/types/library'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adminButtonClass } from '@/features/admin/admin-ui'
import { cancelStorageScan } from '@/shared/api'
import { isScanning } from '@/shared/lib/hooks/use-storage-queries'
import { formatClock } from '@/shared/lib/players'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'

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
  return <span>{t('storageScanElapsed', { time: formatClock((end - Date.parse(scan.createdAt)) / 1000) })}</span>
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
    <div className="flex flex-wrap items-center justify-end gap-2">
      <span className="min-w-0 flex-auto basis-56" id={hint}>
        {t('storageScanCancelHint')}
      </span>
      <button
        type="button"
        className={adminButtonClass}
        aria-describedby={hint}
        disabled={stopping}
        onClick={() => cancel.mutate(scan.id)}
      >
        {stopping ? t('storageScanCancelling') : t('storageScanCancel')}
      </button>
      {cancel.isError && !scan.cancelRequested ? (
        <span role="alert" className="w-full text-danger">
          {t('storageScanCancelFailed')}
        </span>
      ) : null}
    </div>
  )
}

export function StorageScanProgress({ scan }: { scan: StorageScan }) {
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
  return (
    <div className="mt-3 flex min-w-0 flex-col gap-2 text-[13px] text-ink-2 tabular-nums">
      <div className="flex flex-wrap gap-x-4 gap-y-1 font-semibold text-ink">
        {scan.mode ? <span>{t(scan.mode === 'full' ? 'storageScanFull' : 'storageScanIncremental')}</span> : null}
        {scan.strategy ? (
          <span>{t(scan.strategy === 'changes' ? 'storageScanChanges' : 'storageScanListing')}</span>
        ) : null}
        <ScanElapsed scan={scan} />
      </div>
      <dl className="flex flex-wrap gap-x-4 gap-y-1">
        {metrics.map(([label, value]) =>
          value === undefined ? null : (
            <div key={label} className="flex items-baseline gap-1.5">
              <dt>{t(label)}</dt>
              <dd className={cn('font-semibold text-ink', label === 'storageScanErrors' && value > 0 && 'text-danger')}>
                {value.toLocaleString(i18n.language)}
              </dd>
            </div>
          ),
        )}
      </dl>
      {scan.currentFolder ? (
        <p className="[overflow-wrap:anywhere]">
          {t('storageScanLastFolder')}{' '}
          <bdi className="text-ink" translate="no">
            {scan.currentFolder}
          </bdi>
        </p>
      ) : null}
      {isScanning(scan) ? <CancelScan scan={scan} /> : null}
    </div>
  )
}
