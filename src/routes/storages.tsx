import type { StorageScan } from '@shared/types/library'
import type { StorageHealth, StorageSummary } from '@shared/types/storage'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { AddStorageWizard } from '@/features/admin/add-storage-wizard'
import { AdminGlyph, GlyphTile } from '@/features/admin/admin-glyphs'
import { AdminBar, AdminMain, AdminSection, adminButtonLightClass, adminCardClass } from '@/features/admin/admin-ui'
import { CookieCloudSheet, CookieCloudTrigger } from '@/features/admin/cookie-cloud-sheet'
import { EditStorageSheet } from '@/features/admin/edit-storage-sheet'
import { StorageLineSheet } from '@/features/admin/playback-line-sheet'
import { StorageCards } from '@/features/admin/storage-cards'
import { StorageRoutingTab } from '@/features/admin/storage-routing-tab'
import { useProGate } from '@/features/license/pro-gate'
import { StorageScanDialog } from '@/features/storage-scans'
import { StorageMatchWorkspace } from '@/routes/storage-match'
import { checkStorageHealth, createStorageScan } from '@/shared/api'
import {
  useCookieCloud,
  useStorageScans,
  useStorages,
  useStorageUsage,
  useUnidentifiedCounts,
} from '@/shared/lib/hooks/use-storage-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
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
  const [upload, setUpload] = useState(false)
  const [lineStorage, setLineStorage] = useState<StorageSummary | null>(null)
  const [lineOpen, setLineOpen] = useState(false)
  const [scanStorageId, setScanStorageId] = useState<string | null>(null)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [searchParams] = useSearchParams()
  const matching = searchParams.get('match') === '1'
  const tab = searchParams.get('tab') === 'routing' ? 'routing' : 'storages'
  const usage = useStorageUsage()
  const cookieCloud = useCookieCloud()
  const scans = useStorageScans()
  const unidentified = useUnidentifiedCounts()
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
    onError: () => toast.error(t('storageScanFailed')),
  })
  const rows = [...items]
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((item) => ({
      item,
      usage: usage.data?.storages.find((report) => report.storageId === item.id),
      scan: scans.data?.find((scan) => scan.storageId === item.id),
      unidentified: unidentified.data?.[item.id] ?? 0,
      checking: checkingId === item.id,
      starting: startScan.isPending && startScan.variables.storageId === item.id,
    }))
  const shownScan = rows.find((row) => row.item.id === scanStorageId)
  const editingUsage = editStorage
    ? usage.data?.storages.find((report) => report.storageId === editStorage.id)
    : undefined
  const editingHoldsFiles = !editingUsage || Object.values(editingUsage.byKind).some((bytes) => bytes > 0)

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

        <StorageLineSheet
          upload={upload}
          storage={lineStorage}
          open={lineOpen}
          onOpenChange={setLineOpen}
          onUpdated={handleUpdated}
        />

        {shownScan?.scan ? (
          <StorageScanDialog
            name={shownScan.item.name}
            scan={shownScan.scan}
            onOpenChange={(open) => {
              if (!open) setScanStorageId(null)
            }}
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
              <StorageCards
                rows={rows}
                loadingUsage={usage.isLoading}
                actions={{
                  onScan: (item, mode) => startScan.mutate({ storageId: item.id, mode }),
                  onShowScan: (item) => setScanStorageId(item.id),
                  onCheck: (item) => void handleHealthCheck(item.id),
                  onChooseLine: (item, upload = false) => {
                    setUpload(upload)
                    setLineStorage(item)
                    setLineOpen(true)
                  },
                  onEdit: openEdit,
                }}
              />
            )}
          </AdminSection>
        )}
      </AdminMain>
    </>
  )
}
