import {
  COOKIE_CLOUD_DRIVE_KINDS,
  type CookieCloudDriveKind,
  type CookieCloudSummary,
  isCookieCloudPrimaryDrive,
} from '@shared/types/storage'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, LoaderCircle, Lock, RefreshCw } from 'lucide-react'
import { type FormEvent, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdminGlyph, GlyphTile, STORAGE_GLYPHS } from '@/features/admin/admin-glyphs'
import { adminButtonClass, adminButtonLightClass, DotLabel, fromNow } from '@/features/admin/admin-ui'
import { deleteCookieCloud, syncCookieCloud } from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { ConfirmDeleteButton } from '@/shared/ui/confirm-delete-button'
import { Input } from '@/shared/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/shared/ui/sheet'

interface CookieCloudTriggerProps {
  summary: CookieCloudSummary | undefined
  onClick: () => void
}

export function CookieCloudTrigger({ summary, onClick }: CookieCloudTriggerProps) {
  const { t } = useTranslation()
  const configured = Boolean(summary?.configured)
  const detectedCount = summary?.drives?.length ?? 0

  return (
    <button type="button" className={adminButtonClass} onClick={onClick}>
      <i aria-hidden="true" className={cn('size-2 rounded-full', configured ? 'bg-ready' : 'bg-ink-3/60')} />
      <span>{t('cookieCloudTitle')}</span>
      {configured && detectedCount > 0 ? (
        <span className="rounded-full bg-ready/15 px-1.5 py-0.5 font-semibold text-[11px] text-ready leading-none tabular-nums">
          {detectedCount}
        </span>
      ) : null}
    </button>
  )
}

interface CookieCloudSheetProps {
  open: boolean
  summary: CookieCloudSummary | undefined
  onOpenChange: (open: boolean) => void
}

function driveLabelKey(kind: CookieCloudDriveKind): string {
  return kind === 'aliyundrive' ? 'storageKindAliyunDrive' : `storageDrive_${kind}`
}

export function CookieCloudSheet({ open, summary, onOpenChange }: CookieCloudSheetProps) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const idPrefix = useId()
  const formId = `${idPrefix}-form`
  const [endpoint, setEndpoint] = useState('')
  const [uuid, setUuid] = useState('')
  const [password, setPassword] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setEndpoint(summary?.endpoint ?? '')
    setUuid(summary?.uuid ?? '')
    setPassword('')
    setFormError(null)
  }, [open, summary?.endpoint, summary?.uuid])

  const syncMutation = useMutation({
    mutationFn: syncCookieCloud,
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.cookieCloud, next)
      setPassword('')
      setFormError(null)
      toast.success(t('cookieCloudSynced', { count: next.drives.length }))
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t('cookieCloudSyncFailed')
      setFormError(message)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteCookieCloud,
    onSuccess: () => {
      queryClient.setQueryData<CookieCloudSummary>(queryKeys.cookieCloud, {
        configured: false,
        endpoint: null,
        uuid: null,
        syncedAt: null,
        drives: [],
      })
      setEndpoint('')
      setUuid('')
      setPassword('')
      setFormError(null)
      toast.success(t('cookieCloudDisconnected'))
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : t('cookieCloudDisconnectFailed'))
    },
  })

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setFormError(null)
    if (!endpoint.trim() || !uuid.trim() || (!summary?.configured && !password.trim())) {
      setFormError(t('storageWizardFieldRequired'))
      return
    }
    syncMutation.mutate({
      endpoint: endpoint.trim(),
      uuid: uuid.trim(),
      ...(password.trim() ? { password: password.trim() } : {}),
    })
  }

  const configured = Boolean(summary?.configured)
  const detectedSet = new Set(summary?.drives ?? [])
  const syncedAgo = summary?.syncedAt ? fromNow(summary.syncedAt, i18n.language) : null

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 bg-ground-raise p-0 sm:max-w-[520px] data-[side=right]:sm:max-w-[520px]"
      >
        <SheetHeader className="shrink-0 gap-3 border-line border-b px-6 pt-5 pb-4">
          <div className="flex items-center justify-between gap-3 pr-9">
            <div className="flex min-w-0 items-center gap-3.5">
              <GlyphTile name="cloud" />
              <div className="min-w-0">
                <SheetTitle className="truncate font-semibold text-[18px] text-ink tracking-[-0.02em]">
                  {t('cookieCloudTitle')}
                </SheetTitle>
                <SheetDescription className="mt-1 flex items-center gap-2 text-[13px] text-ink-3">
                  {configured ? (
                    <DotLabel tone="ok">
                      {syncedAgo ? t('cookieCloudSyncedAt', { when: syncedAgo }) : t('cookieCloudConnected')}
                    </DotLabel>
                  ) : (
                    <DotLabel tone="off">{t('cookieCloudNotConfigured')}</DotLabel>
                  )}
                </SheetDescription>
              </div>
            </div>
            {configured ? (
              <button
                type="button"
                className={adminButtonClass}
                disabled={syncMutation.isPending}
                onClick={() => syncMutation.mutate({})}
              >
                {syncMutation.isPending ? (
                  <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                )}
                {t('cookieCloudSyncNow')}
              </button>
            ) : null}
          </div>
        </SheetHeader>

        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          <section className="space-y-3">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="font-semibold text-[13px] text-ink">{t('cookieCloudSupportedDrives')}</h3>
              <span className="font-medium text-[12px] text-ink-3 tabular-nums">
                {t('cookieCloudDetectedCount', {
                  detected: detectedSet.size,
                  total: COOKIE_CLOUD_DRIVE_KINDS.length,
                })}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {COOKIE_CLOUD_DRIVE_KINDS.map((kind) => {
                const ready = detectedSet.has(kind)
                const primary = isCookieCloudPrimaryDrive(kind)
                return (
                  <div
                    key={kind}
                    className={cn(
                      'flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 transition-colors',
                      ready ? 'border-ready/30 bg-ready/[0.06]' : 'border-line bg-glass/50',
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <AdminGlyph name={STORAGE_GLYPHS[kind]} className="size-7 rounded-[7px]" />
                      <div className="min-w-0">
                        <span className="block truncate font-medium text-[13px] text-ink">
                          {t(driveLabelKey(kind))}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] text-ink-3">
                          {t(primary ? 'cookieCloudScopeFull' : 'cookieCloudScopeShare')}
                        </span>
                      </div>
                    </div>
                    {ready ? (
                      <span
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-ready/15 text-ready"
                        title={t('cookieCloudDriveReady')}
                      >
                        <Check className="size-3" strokeWidth={2.5} aria-hidden="true" />
                      </span>
                    ) : (
                      <span
                        className="inline-flex size-5 shrink-0 items-center justify-center"
                        title={t('cookieCloudDriveMissing')}
                      >
                        <i aria-hidden="true" className="size-1.5 rounded-full bg-ink-3/40" />
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          </section>

          <form id={formId} onSubmit={handleSubmit} className="space-y-4 border-line border-t pt-5">
            <h3 className="font-semibold text-[13px] text-ink">{t('cookieCloudConnectionSection')}</h3>

            <label htmlFor={`${idPrefix}-endpoint`} className="grid gap-1.5 font-medium text-[13px] text-ink">
              {t('cookieCloudServerUrl')}
              <Input
                id={`${idPrefix}-endpoint`}
                type="url"
                placeholder="https://cookiecloud.example.com"
                value={endpoint}
                onChange={(event) => {
                  setEndpoint(event.target.value)
                  setFormError(null)
                }}
              />
            </label>

            <label htmlFor={`${idPrefix}-uuid`} className="grid gap-1.5 font-medium text-[13px] text-ink">
              {t('cookieCloudUuid')}
              <Input
                id={`${idPrefix}-uuid`}
                type="text"
                autoComplete="off"
                placeholder="uuid"
                value={uuid}
                onChange={(event) => {
                  setUuid(event.target.value)
                  setFormError(null)
                }}
              />
            </label>

            <label htmlFor={`${idPrefix}-password`} className="grid gap-1.5 font-medium text-[13px] text-ink">
              {t('cookieCloudPassword')}
              <Input
                id={`${idPrefix}-password`}
                type="password"
                autoComplete="new-password"
                placeholder={configured ? t('storageLeaveEmpty') : '••••••••'}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value)
                  setFormError(null)
                }}
              />
            </label>

            {formError ? (
              <p
                role="alert"
                className="rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[12px] text-danger leading-relaxed"
              >
                {formError}
              </p>
            ) : null}

            <div className="flex items-start gap-2.5 rounded-xl border border-line bg-glass/40 px-3.5 py-2.5 text-[12px] text-ink-3 leading-relaxed">
              <Lock className="mt-0.5 size-3.5 shrink-0 text-ink-2" aria-hidden="true" />
              <span>{t('cookieCloudSheetDesc')}</span>
            </div>
          </form>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-line border-t bg-ground-raise px-6 py-4">
          <div>
            {configured ? (
              <ConfirmDeleteButton
                label={t('cookieCloudDisconnect')}
                title={t('cookieCloudDisconnect')}
                description={t('cookieCloudDisconnectConfirm')}
                onConfirm={async () => {
                  await deleteMutation.mutateAsync()
                }}
              />
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className={adminButtonClass} onClick={() => onOpenChange(false)}>
              {t('cancel')}
            </button>
            <button type="submit" form={formId} className={adminButtonLightClass} disabled={syncMutation.isPending}>
              {syncMutation.isPending ? (
                <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              ) : null}
              {t(syncMutation.isPending ? 'cookieCloudSyncing' : 'cookieCloudSaveAndSync')}
            </button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}
