import type { StorageDirectoryKey, StorageHealth, StorageSummary } from '@shared/types/storage'
import { DRIVE_REAUTHORIZATION_MESSAGE, isSessionDrive } from '@shared/types/storage'
import {
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderSearch,
  LoaderCircle,
  PlugZap,
  Sparkles,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdminGlyph, GlyphTile } from '@/components/admin/admin-glyphs'
import { adminButtonClass, adminButtonLightClass, DotLabel } from '@/components/admin/admin-ui'
import { authorizeAliyunDrive } from '@/components/admin/aliyundrive-authorization'
import { AliyunDriveScanCard } from '@/components/admin/aliyundrive-scan'
import { FolderBrowser } from '@/components/admin/folder-browser'
import { authorizeGoogleDrive } from '@/components/admin/google-drive-authorization'
import { AuthorizationCancelled } from '@/components/admin/oauth-popup'
import { authorizeOneDrive } from '@/components/admin/onedrive-authorization'
import { StorageDirectoriesFields, validateStorageDirectoriesForm } from '@/components/admin/storage-directories-fields'
import {
  buildWizardStorageInput,
  type CapacityUnit,
  createWizardForm,
  driveCredentialsError,
  extractB2Region,
  getStoragePreset,
  isRegionDrivenPreset,
  parseCapacityInput,
  parseRcloneConfig,
  resolveWizardEndpoint,
  resolveWizardPrefix,
  STORAGE_PRESETS,
  type StoragePreset,
  type StoragePresetId,
  type WizardFormState,
} from '@/components/admin/storage-presets'
import { authorizeZpan } from '@/components/admin/zpan-authorization'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import { checkStorageHealth, createStorage, testStorage } from '@/lib/api'
import { cn } from '@/lib/utils'
import { AliyunShareSession, DriveFields } from './drive-fields'

type WizardStep = 'choose' | 'connect' | 'location' | 'done'

type TestStatus =
  | { state: 'idle' }
  | { state: 'testing' }
  | { state: 'ok'; message: string }
  | { state: 'error'; message: string }

interface AddStorageWizardProps {
  open: boolean
  existingCount: number
  onOpenChange: (open: boolean) => void
  onCreated: (storage: StorageSummary, health?: StorageHealth) => void
  onScanCreated: (storage: StorageSummary) => void
  onEditCreated: (storage: StorageSummary) => void
  onCreateError?: (error: unknown) => boolean
}

const STEPS: readonly { id: Exclude<WizardStep, 'done'>; labelKey: string }[] = [
  { id: 'choose', labelKey: 'storageWizardStepChoose' },
  { id: 'connect', labelKey: 'storageWizardStepConnect' },
  { id: 'location', labelKey: 'storageWizardStepLocation' },
]

export function AddStorageWizard({
  open,
  existingCount,
  onOpenChange,
  onCreated,
  onScanCreated,
  onEditCreated,
  onCreateError,
}: AddStorageWizardProps) {
  const { t } = useTranslation()
  const isFirstStorage = existingCount === 0

  const [step, setStep] = useState<WizardStep>('choose')
  const [form, setForm] = useState<WizardFormState>(() => createWizardForm('s3_r2', isFirstStorage))
  const [rcloneOpen, setRcloneOpen] = useState(false)
  const [rcloneText, setRcloneText] = useState('')
  const [rcloneError, setRcloneError] = useState<string | null>(null)
  const [rcloneImportedFrom, setRcloneImportedFrom] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [showSecret, setShowSecret] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [dirErrors, setDirErrors] = useState<Partial<Record<StorageDirectoryKey, string>>>({})
  const [dirConflictError, setDirConflictError] = useState<string | null>(null)
  const [oauthAuthorizing, setOauthAuthorizing] = useState(false)
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [authorizedAccount, setAuthorizedAccount] = useState<string | null>(null)
  const [zpanAuthorizing, setZpanAuthorizing] = useState(false)
  const [zpanError, setZpanError] = useState<string | null>(null)
  const [testStatus, setTestStatus] = useState<TestStatus>({ state: 'idle' })
  const [saving, setSaving] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [createdStorage, setCreatedStorage] = useState<StorageSummary | null>(null)
  const [createdHealth, setCreatedHealth] = useState<StorageHealth | null>(null)
  const [checkingCreated, setCheckingCreated] = useState(false)

  const wasOpen = useRef(false)
  useEffect(() => {
    const opening = open && !wasOpen.current
    wasOpen.current = open
    if (opening) {
      setStep('choose')
      setForm(createWizardForm('s3_r2', existingCount === 0))
      setRcloneOpen(false)
      setRcloneText('')
      setRcloneError(null)
      setRcloneImportedFrom(null)
      setAdvancedOpen(false)
      setShowSecret(false)
      setFieldErrors({})
      setDirErrors({})
      setDirConflictError(null)
      setOauthAuthorizing(false)
      setOauthError(null)
      setAuthorizedAccount(null)
      setZpanAuthorizing(false)
      setZpanError(null)
      setTestStatus({ state: 'idle' })
      setSaving(false)
      setSubmitError(null)
      setCreatedStorage(null)
      setCreatedHealth(null)
      setCheckingCreated(false)
    }
  }, [open, existingCount])

  const preset = getStoragePreset(form.presetId)
  const drivePresets = STORAGE_PRESETS.filter((item) => item.group === 'drive')
  const objectPresets = STORAGE_PRESETS.filter((item) => item.group === 'object')

  function selectPreset(presetId: StoragePresetId) {
    const next = createWizardForm(presetId, isFirstStorage)
    if (isSessionDrive(presetId)) next.name = t(getStoragePreset(presetId).labelKey)
    setForm(next)
    setFieldErrors({})
    setOauthError(null)
    setAuthorizedAccount(null)
    setZpanError(null)
    setTestStatus({ state: 'idle' })
    setAdvancedOpen(false)
    setRcloneImportedFrom(null)
    setStep('connect')
  }

  function handleImportRclone() {
    const parsed = parseRcloneConfig(rcloneText, isFirstStorage)
    if (!parsed) {
      setRcloneError(t('storageWizardRcloneInvalid'))
      return
    }
    setForm(parsed.form)
    setRcloneImportedFrom(parsed.sectionName)
    setRcloneError(null)
    setFieldErrors({})
    setTestStatus({ state: 'idle' })
    setStep('connect')
  }

  function validateConnectStep(): Record<string, string> {
    const errors: Record<string, string> = {}
    const endpoint = resolveWizardEndpoint(form)

    if (preset.kind === 's3') {
      if (form.presetId === 's3_r2' && !form.endpointOverridden && !form.r2AccountId.trim()) {
        errors.r2AccountId = t('storageWizardFieldRequired')
      } else if (!endpoint) {
        errors.endpoint = t('storageWizardFieldRequired')
      } else if (!isValidHttpUrl(endpoint)) {
        errors.endpoint = t('storageWizardInvalidUrl')
      }
      if (!form.bucket.trim()) errors.bucket = t('storageWizardFieldRequired')
      if (!form.accessKeyId.trim()) errors.accessKeyId = t('storageWizardFieldRequired')
      if (!form.secretAccessKey.trim()) errors.secretAccessKey = t('storageWizardFieldRequired')
    } else if (preset.kind === 'zpan') {
      if (!endpoint) errors.endpoint = t('storageWizardFieldRequired')
      else if (!isValidHttpUrl(endpoint)) errors.endpoint = t('storageWizardInvalidUrl')
      if (!form.zpanAuthorization) errors.zpanAuthorization = t('storageWizardOAuthRequired')
    } else if (isSessionDrive(preset.kind)) {
      const error = driveCredentialsError(preset.kind, form)
      if (error) errors.driveSession = t(error)
    } else if (preset.kind === 'google_drive') {
      if (!form.clientId.trim()) errors.clientId = t('storageWizardFieldRequired')
      if (!form.clientSecret.trim()) errors.clientSecret = t('storageWizardFieldRequired')
      if (!form.refreshToken.trim()) errors.refreshToken = t('storageWizardOAuthRequired')
    } else if (preset.kind === 'onedrive') {
      if (!form.clientId.trim()) errors.clientId = t('storageWizardFieldRequired')
      if (!form.refreshToken.trim()) errors.refreshToken = t('storageWizardOAuthRequired')
    } else if (preset.kind === 'aliyundrive') {
      if (form.aliyunDriveMode === 'app') {
        if (!form.clientId.trim()) errors.clientId = t('storageWizardFieldRequired')
        if (!form.clientSecret.trim()) errors.clientSecret = t('storageWizardFieldRequired')
      } else if (!isValidHttpUrl(form.aliyunDriveRelay.trim())) {
        errors.aliyunDriveRelay = t('storageWizardInvalidUrl')
      }
      if (!form.aliyunDriveAuthorization) errors.refreshToken = t('storageWizardOAuthRequired')
    }
    return errors
  }

  async function handleTestConnection() {
    const errors = validateConnectStep()
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return

    setTestStatus({ state: 'testing' })
    try {
      const payload = buildWizardStorageInput(form)
      const result = await testStorage({
        kind: payload.kind,
        ...(payload.endpoint ? { endpoint: payload.endpoint } : {}),
        ...(payload.bucket ? { bucket: payload.bucket } : {}),
        credentials: payload.credentials,
      })
      setTestStatus({ state: 'ok', message: result.message || t('storageWizardTestSuccess') })
    } catch (error) {
      setTestStatus({
        state: 'error',
        message: error instanceof Error && error.message ? error.message : t('storageHealthCheckFailed'),
      })
    }
  }

  function handleContinueToLocation() {
    const errors = validateConnectStep()
    setFieldErrors(errors)
    if (errors.endpoint && preset.kind === 'zpan') setAdvancedOpen(true)
    if (Object.keys(errors).length > 0) return
    setSubmitError(null)
    setStep('location')
  }

  function handleOAuthAuthorize() {
    const errors: Record<string, string> = {}
    if (!form.clientId.trim()) errors.clientId = t('storageWizardFieldRequired')
    if ((preset.kind === 'google_drive' || preset.kind === 'aliyundrive') && !form.clientSecret.trim()) {
      errors.clientSecret = t('storageWizardFieldRequired')
    }
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return
    setOauthError(null)
    setOauthAuthorizing(true)
    const granted: Promise<{ account: string | null; patch: Partial<WizardFormState> }> =
      preset.kind === 'aliyundrive'
        ? authorizeAliyunDrive({ clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim() }).then(
            (result) => ({ account: result.account, patch: { aliyunDriveAuthorization: result.authorization } }),
          )
        : (preset.kind === 'google_drive'
            ? authorizeGoogleDrive({ clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim() })
            : authorizeOneDrive({
                clientId: form.clientId.trim(),
                ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
                ...(form.tenantId.trim() ? { tenantId: form.tenantId.trim() } : {}),
              })
          ).then((result) => ({ account: result.account, patch: { refreshToken: result.refreshToken } }))
    granted
      .then((granted) => {
        clearFieldError('refreshToken')
        setAuthorizedAccount(granted.account)
        updateForm(granted.patch)
      })
      .catch((error: unknown) => {
        if (!(error instanceof AuthorizationCancelled)) {
          setOauthError(error instanceof Error ? error.message : t('storageHealthCheckFailed'))
        }
      })
      .finally(() => setOauthAuthorizing(false))
  }

  async function handleZpanAuthorize() {
    const endpoint = form.endpoint.trim()
    if (!isValidHttpUrl(endpoint)) {
      setFieldErrors((current) => ({ ...current, endpoint: t('storageWizardInvalidUrl') }))
      setAdvancedOpen(true)
      return
    }
    setZpanError(null)
    setZpanAuthorizing(true)
    try {
      const result = await authorizeZpan(endpoint)
      clearFieldError('zpanAuthorization')
      updateForm({ zpanAuthorization: result.authorization })
    } catch (error) {
      if (!(error instanceof AuthorizationCancelled)) {
        setZpanError(error instanceof Error ? error.message : t('storageHealthCheckFailed'))
      }
    } finally {
      setZpanAuthorizing(false)
    }
  }

  async function handleSubmit() {
    if (preset.kind === 's3') {
      const parsed = parseCapacityInput(form.capacityLimit, form.capacityUnit)
      if (!parsed.valid) {
        setFieldErrors((current) => ({ ...current, capacityLimit: t('storageCapacityLimitInvalid') }))
        return
      }
    }
    const dirCheck = validateStorageDirectoriesForm(form.directories, t)
    setDirErrors(dirCheck.fieldErrors)
    setDirConflictError(dirCheck.conflictError)
    if (Object.keys(dirCheck.fieldErrors).length > 0 || dirCheck.conflictError) return
    setSubmitError(null)
    setSaving(true)
    try {
      const payload = buildWizardStorageInput(form)
      const { item } = await createStorage(payload)
      setCreatedStorage(item)
      setStep('done')
      onCreated(item)

      setCheckingCreated(true)
      const health = await checkStorageHealth(item.id).catch(() => null)
      if (health) {
        setCreatedHealth(health)
        onCreated(
          {
            ...item,
            healthStatus: health.status,
            healthMessage: health.message,
            healthCheckedAt: health.checkedAt,
          },
          health,
        )
      }
      setCheckingCreated(false)
    } catch (error) {
      if (onCreateError?.(error)) return
      setSubmitError(error instanceof Error ? error.message : t('storageCreateFailed'))
    } finally {
      setSaving(false)
    }
  }

  function updateForm(patch: Partial<WizardFormState>) {
    setForm((current) => ({ ...current, ...patch }))
    setTestStatus({ state: 'idle' })
    setSubmitError(null)
  }

  function clearFieldError(field: string) {
    if (!fieldErrors[field]) return
    setFieldErrors((current) => {
      const next = { ...current }
      delete next[field]
      return next
    })
  }

  const stepIndex = STEPS.findIndex((item) => item.id === step)
  const resolvedEndpoint = resolveWizardEndpoint(form)
  const resolvedPrefix = resolveWizardPrefix(form)
  const oauthCallbackUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/storages/${preset.kind === 'google_drive' ? 'google-drive' : preset.kind}/callback`
      : '/api/storages/google-drive/callback'

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 bg-ground-raise p-0 sm:max-w-xl data-[side=right]:sm:max-w-xl">
        <SheetHeader className="shrink-0 gap-1.5 border-line border-b px-6 pt-5 pr-14 pb-4 max-[400px]:pl-4">
          <SheetTitle className="font-bold text-[18px] text-ink tracking-[-0.01em]">{t('addStorage')}</SheetTitle>
          <SheetDescription className="text-[13px] text-ink-3">
            {step === 'choose'
              ? t('storageWizardChooseDesc')
              : step === 'connect'
                ? t('storageWizardConnectDesc', { provider: t(preset.labelKey) })
                : step === 'location'
                  ? t('storageWizardLocationDesc')
                  : t('storageWizardDoneDesc')}
          </SheetDescription>
          {step !== 'done' ? (
            <nav aria-label={t('addStorage')} className="mt-2 flex items-center gap-2 pt-1 max-[400px]:gap-1">
              {STEPS.map((item, idx) => {
                const active = item.id === step
                const completed = idx < stepIndex
                return (
                  <div key={item.id} className="flex items-center gap-2 max-[400px]:gap-1">
                    <button
                      type="button"
                      disabled={!completed}
                      onClick={() => {
                        if (completed) setStep(item.id)
                      }}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-semibold transition-colors max-[400px]:px-2',
                        active && 'bg-brand text-brand-ink',
                        completed && 'bg-glass-hover text-ink hover:bg-ink/20',
                        !active && !completed && 'bg-glass text-ink-3',
                      )}
                    >
                      <span className="tabular-nums">{completed ? <Check className="size-3" /> : idx + 1}</span>
                      {t(item.labelKey)}
                    </button>
                    {idx < STEPS.length - 1 ? (
                      <ChevronRight className="size-3.5 text-ink-3" aria-hidden="true" />
                    ) : null}
                  </div>
                )
              })}
            </nav>
          ) : null}
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-6 py-5 max-[400px]:px-4">
          {step === 'choose' ? (
            <div className="flex flex-col gap-5">
              <div>
                <h3 className="mb-2.5 font-semibold text-[12px] text-ink-3 uppercase tracking-[0.08em]">
                  {t('storageWizardGroupDrives')}
                </h3>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {drivePresets.map((item) => (
                    <ProviderCard key={item.id} preset={item} onSelect={() => selectPreset(item.id)} />
                  ))}
                </div>
              </div>

              <div>
                <h3 className="mb-2.5 font-semibold text-[12px] text-ink-3 uppercase tracking-[0.08em]">
                  {t('storageWizardGroupObject')}
                </h3>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {objectPresets.map((item) => (
                    <ProviderCard key={item.id} preset={item} onSelect={() => selectPreset(item.id)} />
                  ))}
                </div>
              </div>

              <div className="rounded-xl border border-line bg-glass p-3.5">
                <button
                  type="button"
                  onClick={() => {
                    setRcloneOpen((current) => !current)
                    setRcloneError(null)
                  }}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <span className="flex items-center gap-2 font-semibold text-[13px] text-ink">
                    <ClipboardPaste className="size-4 text-ink-2" aria-hidden="true" />
                    {t('storageWizardRcloneTitle')}
                  </span>
                  <ChevronDown
                    className={cn('size-4 text-ink-3 transition-transform', rcloneOpen && 'rotate-180')}
                    aria-hidden="true"
                  />
                </button>
                {rcloneOpen ? (
                  <div className="mt-3 flex flex-col gap-2.5">
                    <p className="text-[12px] text-ink-3">{t('storageWizardRcloneHint')}</p>
                    <textarea
                      rows={5}
                      value={rcloneText}
                      onChange={(event) => {
                        setRcloneText(event.target.value)
                        setRcloneError(null)
                      }}
                      placeholder={
                        '[my-r2]\ntype = s3\nprovider = Cloudflare\naccess_key_id = ...\nsecret_access_key = ...\nendpoint = https://<account-id>.r2.cloudflarestorage.com'
                      }
                      className="w-full rounded-lg border border-line bg-ground px-3 py-2 font-mono text-[12px] text-ink outline-none placeholder:text-ink-3 focus:border-ink/40"
                    />
                    {rcloneError ? <p className="text-[12px] text-danger">{rcloneError}</p> : null}
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={!rcloneText.trim()}
                        onClick={handleImportRclone}
                        className={adminButtonLightClass}
                      >
                        {t('storageWizardRcloneParse')}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {step === 'connect' ? (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3 rounded-xl border border-line bg-glass p-3">
                <GlyphTile name={preset.glyph} />
                <div className="min-w-0 flex-1">
                  <b className="block truncate font-semibold text-[14px] text-ink">{t(preset.labelKey)}</b>
                  <span className="block truncate text-[12px] text-ink-3">{t(preset.descKey)}</span>
                </div>
                <button type="button" className={adminButtonClass} onClick={() => setStep('choose')}>
                  {t('storageWizardChangeProvider')}
                </button>
              </div>

              {rcloneImportedFrom ? (
                <div className="flex items-center gap-2 rounded-lg border border-line bg-glass px-3 py-2 text-[12px]">
                  <DotLabel tone="ok">{t('storageWizardRcloneParsed', { name: rcloneImportedFrom })}</DotLabel>
                </div>
              ) : null}

              {isSessionDrive(preset.kind) ? (
                <DriveFields
                  kind={preset.kind}
                  value={form}
                  onChange={(patch) => {
                    clearFieldError('driveSession')
                    updateForm(patch)
                  }}
                  error={fieldErrors.driveSession}
                />
              ) : preset.kind !== 'aliyundrive' || form.aliyunDriveMode === 'app' ? (
                <ProviderGuideCard preset={preset} oauthCallbackUrl={oauthCallbackUrl} />
              ) : null}

              {preset.kind === 'aliyundrive' ? (
                <div className="flex flex-col gap-4">
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <LocationOptionCard
                      selected={form.aliyunDriveMode === 'scan'}
                      badge={t('storageWizardRecommended')}
                      title={t('storageAliyunDriveModeScan')}
                      description={t('storageAliyunDriveModeScanDesc')}
                      onClick={() => {
                        setAuthorizedAccount(null)
                        updateForm({ aliyunDriveMode: 'scan', aliyunDriveAuthorization: '' })
                      }}
                    />
                    <LocationOptionCard
                      selected={form.aliyunDriveMode === 'app'}
                      title={t('storageAliyunDriveModeApp')}
                      description={t('storageAliyunDriveModeAppDesc')}
                      onClick={() => {
                        setAuthorizedAccount(null)
                        updateForm({ aliyunDriveMode: 'app', aliyunDriveAuthorization: '' })
                      }}
                    />
                  </div>
                  {form.aliyunDriveMode === 'scan' ? (
                    <>
                      <WizardField
                        label={t('storageAliyunDriveRelay')}
                        error={fieldErrors.aliyunDriveRelay}
                        hint={t('storageAliyunDriveRelayHint')}
                      >
                        <Input
                          value={form.aliyunDriveRelay}
                          onChange={(event) => {
                            clearFieldError('aliyunDriveRelay')
                            setAuthorizedAccount(null)
                            updateForm({ aliyunDriveRelay: event.target.value, aliyunDriveAuthorization: '' })
                          }}
                          placeholder="https://api.oplist.org"
                        />
                      </WizardField>
                      <AliyunDriveScanCard
                        relay={form.aliyunDriveRelay}
                        authorized={Boolean(form.aliyunDriveAuthorization)}
                        authorizedAccount={authorizedAccount}
                        onRestart={() => clearFieldError('refreshToken')}
                        onAuthorized={(result) => {
                          clearFieldError('refreshToken')
                          setAuthorizedAccount(result.account)
                          updateForm({ aliyunDriveAuthorization: result.authorization })
                        }}
                      />
                      {fieldErrors.refreshToken ? (
                        <p className="text-[12px] text-danger">{fieldErrors.refreshToken}</p>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}

              {form.presetId === 's3_r2' ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <WizardField
                    label={t('storageWizardR2AccountId')}
                    error={fieldErrors.r2AccountId}
                    hint={
                      resolvedEndpoint ? (
                        <span className="font-mono text-[11px]">{resolvedEndpoint}</span>
                      ) : (
                        t('storageWizardR2AccountIdHint')
                      )
                    }
                  >
                    <Input
                      value={form.r2AccountId}
                      onChange={(event) => {
                        clearFieldError('r2AccountId')
                        updateForm({ r2AccountId: event.target.value, endpointOverridden: false })
                      }}
                      placeholder="a1b2c3d4e5f6..."
                    />
                  </WizardField>
                  <WizardField label={t('storageBucket')} error={fieldErrors.bucket}>
                    <Input
                      value={form.bucket}
                      onChange={(event) => {
                        clearFieldError('bucket')
                        updateForm({ bucket: event.target.value })
                      }}
                      placeholder="airtrove-media"
                    />
                  </WizardField>
                </div>
              ) : null}

              {isRegionDrivenPreset(form.presetId) ? (
                <div className="flex flex-col gap-3">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <WizardField
                      label={t('storageRegion')}
                      error={fieldErrors.region}
                      hint={<span className="font-mono text-[11px]">{resolvedEndpoint}</span>}
                    >
                      <Input
                        value={form.region}
                        onChange={(event) => {
                          clearFieldError('region')
                          updateForm({ region: event.target.value, endpointOverridden: false })
                        }}
                        placeholder={preset.defaultRegion}
                      />
                    </WizardField>
                    <WizardField label={t('storageBucket')} error={fieldErrors.bucket}>
                      <Input
                        value={form.bucket}
                        onChange={(event) => {
                          clearFieldError('bucket')
                          updateForm({ bucket: event.target.value })
                        }}
                        placeholder={form.presetId === 's3_cos' ? 'airtrove-1250000000' : 'airtrove-media'}
                      />
                    </WizardField>
                  </div>
                  {preset.regionSuggestions ? (
                    <div className="flex flex-wrap gap-1.5">
                      {preset.regionSuggestions.map((region) => (
                        <button
                          key={region}
                          type="button"
                          onClick={() => updateForm({ region, endpointOverridden: false })}
                          className={cn(
                            'rounded-md px-2.5 py-1 font-mono text-[11px] transition-colors',
                            form.region === region
                              ? 'bg-brand font-semibold text-brand-ink'
                              : 'bg-glass text-ink-2 hover:bg-glass-hover',
                          )}
                        >
                          {region}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {form.presetId === 's3_b2' || form.presetId === 's3_minio' || form.presetId === 's3_other' ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <WizardField label={t('endpoint')} error={fieldErrors.endpoint}>
                    <Input
                      type="url"
                      value={form.endpoint}
                      onChange={(event) => {
                        clearFieldError('endpoint')
                        const nextEndpoint = event.target.value
                        if (form.presetId === 's3_b2') {
                          const detectedRegion = extractB2Region(nextEndpoint)
                          updateForm({
                            endpoint: nextEndpoint,
                            ...(detectedRegion ? { region: detectedRegion } : {}),
                          })
                        } else {
                          updateForm({ endpoint: nextEndpoint })
                        }
                      }}
                      placeholder={
                        form.presetId === 's3_b2'
                          ? 'https://s3.us-west-004.backblazeb2.com'
                          : form.presetId === 's3_minio'
                            ? 'https://minio.example.com'
                            : 'https://s3.example.com'
                      }
                    />
                  </WizardField>
                  <WizardField label={t('storageBucket')} error={fieldErrors.bucket}>
                    <Input
                      value={form.bucket}
                      onChange={(event) => {
                        clearFieldError('bucket')
                        updateForm({ bucket: event.target.value })
                      }}
                      placeholder="airtrove-media"
                    />
                  </WizardField>
                </div>
              ) : null}

              {preset.kind === 's3' ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <WizardField
                    label={
                      form.presetId === 's3_cos'
                        ? 'SecretId'
                        : form.presetId === 's3_b2'
                          ? 'keyID'
                          : t('storageAccessKeyId')
                    }
                    error={fieldErrors.accessKeyId}
                  >
                    <Input
                      value={form.accessKeyId}
                      onChange={(event) => {
                        clearFieldError('accessKeyId')
                        updateForm({ accessKeyId: event.target.value })
                      }}
                      placeholder={
                        form.presetId === 's3_cos' ? 'AKID...' : form.presetId === 's3_b2' ? '004...' : 'AKIA...'
                      }
                    />
                  </WizardField>
                  <WizardField
                    label={
                      form.presetId === 's3_cos'
                        ? 'SecretKey'
                        : form.presetId === 's3_b2'
                          ? 'applicationKey'
                          : t('storageSecretAccessKey')
                    }
                    error={fieldErrors.secretAccessKey}
                  >
                    <SecretInput
                      value={form.secretAccessKey}
                      show={showSecret}
                      onToggle={() => setShowSecret((current) => !current)}
                      onChange={(value) => {
                        clearFieldError('secretAccessKey')
                        updateForm({ secretAccessKey: value })
                      }}
                      placeholder="••••••••"
                    />
                  </WizardField>
                </div>
              ) : null}

              {preset.kind === 'zpan' ? (
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-glass p-3.5">
                    {form.zpanAuthorization ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <DotLabel tone="ok">{t('storageWizardAuthorized')}</DotLabel>
                        <button
                          type="button"
                          onClick={handleZpanAuthorize}
                          disabled={zpanAuthorizing}
                          className={adminButtonClass}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                          {t('storageWizardReauthorize')}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="block font-semibold text-[13px] text-ink">
                            {t('storageWizardAuthorizeZpan')}
                          </span>
                          <span className="block text-[12px] text-ink-3">
                            {zpanAuthorizing ? t('storageWizardZpanAuthorizing') : t('storageWizardZpanAuthorizeDesc')}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={handleZpanAuthorize}
                          disabled={zpanAuthorizing}
                          className={adminButtonLightClass}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                          {t('storageWizardAuthorizeAction')}
                        </button>
                      </div>
                    )}
                    {fieldErrors.zpanAuthorization ? (
                      <p className="text-[12px] text-danger">{fieldErrors.zpanAuthorization}</p>
                    ) : null}
                    {zpanError ? <p className="text-[12px] text-danger">{zpanError}</p> : null}
                  </div>
                </div>
              ) : null}

              {preset.kind === 'google_drive' ||
              preset.kind === 'onedrive' ||
              (preset.kind === 'aliyundrive' && form.aliyunDriveMode === 'app') ? (
                <div className="flex flex-col gap-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <WizardField label={t('storageClientId')} error={fieldErrors.clientId}>
                      <Input
                        value={form.clientId}
                        onChange={(event) => {
                          clearFieldError('clientId')
                          setAuthorizedAccount(null)
                          updateForm({ clientId: event.target.value, refreshToken: '', aliyunDriveAuthorization: '' })
                        }}
                        placeholder="OAuth Client ID"
                      />
                    </WizardField>
                    <WizardField
                      label={t('storageClientSecret')}
                      error={fieldErrors.clientSecret}
                      hint={preset.kind === 'onedrive' ? t('storageWizardOptional') : undefined}
                    >
                      <SecretInput
                        value={form.clientSecret}
                        show={showSecret}
                        onToggle={() => setShowSecret((current) => !current)}
                        onChange={(value) => {
                          clearFieldError('clientSecret')
                          setAuthorizedAccount(null)
                          updateForm({ clientSecret: value, refreshToken: '', aliyunDriveAuthorization: '' })
                        }}
                        placeholder="••••••••"
                      />
                    </WizardField>
                  </div>

                  <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-glass p-3.5">
                    {(preset.kind === 'aliyundrive' ? form.aliyunDriveAuthorization : form.refreshToken.trim()) ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <DotLabel tone="ok">
                          {authorizedAccount
                            ? t('storageWizardAuthorizedAs', { account: authorizedAccount })
                            : t('storageWizardAuthorized')}
                        </DotLabel>
                        <button
                          type="button"
                          onClick={handleOAuthAuthorize}
                          disabled={oauthAuthorizing}
                          className={adminButtonClass}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                          {t('storageWizardReauthorize')}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="block font-semibold text-[13px] text-ink">
                            {preset.kind === 'google_drive'
                              ? t('storageWizardAuthorizeGoogle')
                              : preset.kind === 'aliyundrive'
                                ? t('storageWizardAuthorizeAliyunDrive')
                                : t('storageWizardAuthorizeMicrosoft')}
                          </span>
                          <span className="block text-[12px] text-ink-3">{t('storageWizardAuthorizeDesc')}</span>
                        </div>
                        <button
                          type="button"
                          onClick={handleOAuthAuthorize}
                          disabled={oauthAuthorizing}
                          className={adminButtonLightClass}
                        >
                          {oauthAuthorizing ? (
                            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                          )}
                          {oauthAuthorizing ? t('storageWizardAuthorizing') : t('storageWizardAuthorizeAction')}
                        </button>
                      </div>
                    )}
                    {fieldErrors.refreshToken ? (
                      <p className="text-[12px] text-danger">{fieldErrors.refreshToken}</p>
                    ) : null}
                    {oauthError ? <p className="text-[12px] text-danger">{oauthError}</p> : null}
                  </div>
                </div>
              ) : null}

              {preset.kind === 'aliyundrive' ? (
                <AliyunShareSession
                  value={form.driveSession}
                  onChange={(driveSession) => updateForm({ driveSession })}
                />
              ) : null}
              {preset.kind !== 'google_drive' && !isSessionDrive(preset.kind) ? (
                <div className="rounded-xl border border-line bg-glass px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((current) => !current)}
                    className="flex w-full items-center justify-between text-[13px] font-medium text-ink-2 hover:text-ink"
                  >
                    <span>{t('storageWizardAdvanced')}</span>
                    <ChevronDown
                      className={cn('size-4 text-ink-3 transition-transform', advancedOpen && 'rotate-180')}
                      aria-hidden="true"
                    />
                  </button>
                  {advancedOpen ? (
                    <div className="mt-3 flex flex-col gap-3.5 border-line border-t pt-3">
                      {preset.kind === 'zpan' ? (
                        <WizardField
                          label={t('storageZpanAddress')}
                          error={fieldErrors.endpoint}
                          hint={t('storageZpanAddressHint')}
                        >
                          <Input
                            type="url"
                            value={form.endpoint}
                            onChange={(event) => {
                              clearFieldError('endpoint')
                              updateForm({
                                endpoint: event.target.value,
                                endpointOverridden: true,
                                zpanAuthorization: '',
                              })
                            }}
                            placeholder={preset.defaultEndpoint}
                          />
                        </WizardField>
                      ) : null}
                      {form.presetId === 's3_r2' || isRegionDrivenPreset(form.presetId) ? (
                        <WizardField label={t('endpoint')} error={fieldErrors.endpoint}>
                          <Input
                            type="url"
                            value={form.endpointOverridden ? form.endpoint : resolvedEndpoint}
                            onChange={(event) => {
                              clearFieldError('endpoint')
                              updateForm({ endpoint: event.target.value, endpointOverridden: true })
                            }}
                            placeholder={preset.defaultEndpoint || 'https://...'}
                          />
                        </WizardField>
                      ) : null}
                      {preset.kind === 's3' && !isRegionDrivenPreset(form.presetId) ? (
                        <WizardField label={t('storageRegion')}>
                          <Input
                            value={form.region}
                            onChange={(event) => updateForm({ region: event.target.value })}
                            placeholder={preset.defaultRegion}
                          />
                        </WizardField>
                      ) : null}
                      {preset.kind === 's3' ? (
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <label htmlFor="wizard-force-path-style" className="block font-medium text-[13px] text-ink">
                              {t('storageForcePathStyle')}
                            </label>
                            <span className="block text-[12px] text-ink-3">{t('storageWizardForcePathStyleHint')}</span>
                          </div>
                          <Switch
                            id="wizard-force-path-style"
                            checked={form.forcePathStyle}
                            onCheckedChange={(checked) => updateForm({ forcePathStyle: checked })}
                          />
                        </div>
                      ) : null}
                      {preset.kind === 'aliyundrive' ? (
                        <WizardField label={t('storageAliyunDrive')} hint={t('storageAliyunDriveHint')}>
                          <Select
                            value={form.bucket === 'backup' ? 'backup' : 'resource'}
                            onValueChange={(value) => {
                              if (value === 'resource' || value === 'backup') {
                                updateForm({ bucket: value, prefix: '', folderPath: '' })
                              }
                            }}
                          >
                            <SelectTrigger aria-label={t('storageAliyunDrive')} className="w-full">
                              <SelectValue>
                                {form.bucket === 'backup'
                                  ? t('storageAliyunDriveBackup')
                                  : t('storageAliyunDriveResource')}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                <SelectItem value="resource">{t('storageAliyunDriveResource')}</SelectItem>
                                <SelectItem value="backup">{t('storageAliyunDriveBackup')}</SelectItem>
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </WizardField>
                      ) : null}
                      {preset.kind === 'onedrive' ? (
                        <WizardField label={t('storageTenantId')}>
                          <Input
                            value={form.tenantId}
                            onChange={(event) => updateForm({ tenantId: event.target.value })}
                            placeholder="common"
                          />
                        </WizardField>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {testStatus.state !== 'idle' ? (
                <div
                  className={cn(
                    'flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px]',
                    testStatus.state === 'ok' && 'border-ready/30 bg-ready/10 text-ink',
                    testStatus.state === 'error' && 'border-danger/30 bg-danger/10 text-danger',
                    testStatus.state === 'testing' && 'border-line bg-glass text-ink-2',
                  )}
                >
                  {testStatus.state === 'testing' ? (
                    <>
                      <LoaderCircle className="size-4 animate-spin text-ink-2" aria-hidden="true" />
                      <span>{t('storageChecking')}</span>
                    </>
                  ) : testStatus.state === 'ok' ? (
                    <DotLabel tone="ok">{testStatus.message}</DotLabel>
                  ) : (
                    <>
                      <AdminGlyph name="alert" className="text-danger" />
                      <span>{testStatus.message}</span>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          {step === 'location' ? (
            <div className="flex flex-col gap-5">
              <div className="flex items-center gap-3 rounded-xl border border-line bg-glass p-3">
                <GlyphTile name={preset.glyph} />
                <div className="min-w-0 flex-1">
                  <b className="block truncate font-semibold text-[14px] text-ink">{t(preset.labelKey)}</b>
                  <span className="block truncate font-mono text-[12px] text-ink-3">
                    {preset.kind === 's3' ? `${form.bucket} · ${resolvedEndpoint}` : resolvedEndpoint}
                  </span>
                </div>
                {testStatus.state === 'ok' ? <DotLabel tone="ok">{t('storageHealthy')}</DotLabel> : null}
              </div>

              <WizardField label={t('storageName')}>
                <Input
                  value={form.name}
                  onChange={(event) => updateForm({ name: event.target.value })}
                  placeholder={isSessionDrive(preset.kind) ? t(preset.labelKey) : preset.defaultName}
                />
              </WizardField>

              {preset.kind === 's3' ? (
                <div className="flex flex-col gap-2.5">
                  <span className="font-medium text-[12px] text-ink-3 uppercase tracking-[0.08em]">
                    {t('storageWizardLocationLabel')}
                  </span>
                  <div className="grid gap-2.5 sm:grid-cols-3">
                    <LocationOptionCard
                      selected={form.locationMode === 'app-folder'}
                      badge={t('storageWizardRecommended')}
                      title="/Airtrove"
                      description={t('storageWizardLocationAppFolderDesc')}
                      onClick={() => updateForm({ locationMode: 'app-folder' })}
                    />
                    <LocationOptionCard
                      selected={form.locationMode === 'root'}
                      title={t('storageWizardLocationRoot')}
                      description={t('storageWizardLocationRootDesc')}
                      onClick={() => updateForm({ locationMode: 'root' })}
                    />
                    <LocationOptionCard
                      selected={form.locationMode === 'custom'}
                      title={t('storageWizardLocationCustom')}
                      description={t('storageWizardLocationCustomDesc')}
                      onClick={() => updateForm({ locationMode: 'custom' })}
                    />
                  </div>
                  {form.locationMode === 'custom' ? (
                    <WizardField label={t('storagePrefix')}>
                      <Input
                        value={form.prefix}
                        onChange={(event) => updateForm({ prefix: event.target.value })}
                        placeholder="media/library"
                      />
                    </WizardField>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  <span className="font-medium text-[12px] text-ink-3 uppercase tracking-[0.08em]">
                    {t('storageWizardLocationLabel')}
                  </span>
                  <div
                    className={cn('grid gap-2.5', preset.kind === 'google_drive' ? 'sm:grid-cols-2' : 'sm:grid-cols-3')}
                  >
                    {preset.kind === 'google_drive' ? null : (
                      <LocationOptionCard
                        selected={form.locationMode === 'app-folder'}
                        badge={t('storageWizardRecommended')}
                        title="/Airtrove"
                        description={t('storageWizardLocationAppFolderDesc')}
                        onClick={() => updateForm({ locationMode: 'app-folder' })}
                      />
                    )}
                    <LocationOptionCard
                      selected={form.locationMode === 'root'}
                      title={t('storageWizardLocationRoot')}
                      description={
                        preset.kind === 'google_drive'
                          ? t('storageWizardGdriveRootDesc')
                          : t('storageWizardLocationRootDesc')
                      }
                      onClick={() =>
                        updateForm({
                          locationMode: 'root',
                          ...(preset.kind === 'google_drive' ? { bucket: 'root' } : { prefix: '', folderPath: '' }),
                        })
                      }
                    />
                    <LocationOptionCard
                      selected={form.locationMode === 'custom'}
                      title={t('storageWizardLocationBrowse')}
                      description={t('storageWizardLocationBrowseDesc')}
                      onClick={() =>
                        updateForm({
                          locationMode: 'custom',
                          ...(preset.kind === 'google_drive' ? {} : { prefix: '' }),
                        })
                      }
                    />
                  </div>
                  {form.locationMode === 'custom' ? (
                    <FolderBrowser
                      kind={preset.kind}
                      endpoint={resolvedEndpoint}
                      bucket={
                        preset.kind === 'onedrive' || preset.kind === 'aliyundrive' ? form.bucket : preset.defaultBucket
                      }
                      credentials={buildWizardStorageInput(form).credentials}
                      value={preset.kind === 'google_drive' ? form.bucket : form.prefix}
                      onSelect={({ locator, path }) =>
                        updateForm({
                          folderPath: path.join(' / '),
                          ...(preset.kind === 'google_drive'
                            ? { bucket: locator || 'root' }
                            : { prefix: locator, ...(locator ? {} : { folderPath: '' }) }),
                        })
                      }
                      onAuthorization={(authorization) =>
                        setForm((current) => ({ ...current, zpanAuthorization: authorization }))
                      }
                    />
                  ) : null}
                </div>
              )}

              {preset.kind === 's3' ? null : (
                <div className="flex items-center gap-2 rounded-lg bg-glass px-3 py-2 text-[12px] text-ink-2">
                  <Folder className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                  <span className="truncate">
                    {t('storageWizardPathPreview', {
                      path: resolvedPrefix ? `/${resolvedPrefix}/Movies/...` : '/Movies/...',
                    })}
                  </span>
                </div>
              )}

              <StorageDirectoriesFields
                value={form.directories}
                prefix={resolvedPrefix ?? ''}
                onChange={(directories) => {
                  setDirErrors({})
                  setDirConflictError(null)
                  updateForm({ directories })
                }}
                fieldErrors={dirErrors}
                conflictError={dirConflictError}
              />

              {preset.kind === 's3' ? (
                <WizardField
                  label={t('storageCapacityLimit')}
                  hint={t('storageCapacityLimitHint')}
                  error={fieldErrors.capacityLimit}
                >
                  <div className="flex gap-2">
                    <Input
                      aria-label={t('storageCapacityLimit')}
                      type="number"
                      min="0"
                      step="any"
                      value={form.capacityLimit}
                      onChange={(event) => {
                        clearFieldError('capacityLimit')
                        updateForm({ capacityLimit: event.target.value })
                      }}
                      placeholder={t('storageCapacityLimitPlaceholder')}
                      className="flex-1"
                    />
                    <Select
                      value={form.capacityUnit}
                      onValueChange={(value) => {
                        if (value === 'GB' || value === 'TB') {
                          clearFieldError('capacityLimit')
                          updateForm({ capacityUnit: value as CapacityUnit })
                        }
                      }}
                    >
                      <SelectTrigger aria-label={t('storageCapacityUnit')} className="w-24 shrink-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="GB">GB</SelectItem>
                          <SelectItem value="TB">TB</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </WizardField>
              ) : null}

              {isFirstStorage ? (
                <div className="flex items-center gap-2.5 rounded-xl border border-line bg-glass px-3.5 py-3 text-[13px] text-ink-2">
                  <Sparkles className="size-4 shrink-0 text-ready" aria-hidden="true" />
                  <span>{t('storageWizardFirstDefaultHint')}</span>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-glass px-3.5 py-3">
                  <div>
                    <label htmlFor="wizard-is-default" className="block font-semibold text-[13px] text-ink">
                      {t('storageWizardSetDefaultTitle')}
                    </label>
                    <span className="block text-[12px] text-ink-3">{t('storageWizardSetDefaultDesc')}</span>
                  </div>
                  <Switch
                    id="wizard-is-default"
                    checked={form.isDefault}
                    onCheckedChange={(checked) => updateForm({ isDefault: checked })}
                  />
                </div>
              )}

              {submitError ? (
                <div className="flex items-center gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[13px] text-danger">
                  <AdminGlyph name="alert" className="text-danger" />
                  <span>{submitError}</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {step === 'done' && createdStorage ? (
            <div className="flex flex-col gap-4 py-1">
              <div className="flex items-center gap-3.5 rounded-2xl border border-line bg-glass p-4">
                <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-ready/15 text-ready">
                  <Check className="size-5" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <b className="block truncate font-semibold text-[16px] text-ink">
                    {t('storageWizardDoneTitle', { name: createdStorage.name })}
                  </b>
                  <div className="mt-1">
                    {checkingCreated ? (
                      <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-3">
                        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                        {t('storageChecking')}
                      </span>
                    ) : createdHealth?.status === 'online' ? (
                      <DotLabel tone="ok">{t('storageHealthy')}</DotLabel>
                    ) : createdHealth?.status === 'offline' ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <DotLabel tone="warn">
                          {createdHealth.message === DRIVE_REAUTHORIZATION_MESSAGE
                            ? t('storageDriveNeedsAuthorization')
                            : createdHealth.message || t('storageUnreachable')}
                        </DotLabel>
                        <button
                          type="button"
                          onClick={() => {
                            onOpenChange(false)
                            onEditCreated(createdStorage)
                          }}
                          className="text-[12px] font-semibold text-ink underline underline-offset-2"
                        >
                          {t('editStorage')}
                        </button>
                      </div>
                    ) : (
                      <DotLabel tone="off">{t('storageNotChecked')}</DotLabel>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-3 rounded-2xl border border-line bg-ground p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <b className="block font-semibold text-[14px] text-ink">{t('storageWizardScanPromptTitle')}</b>
                  <p className="mt-0.5 text-[12px] text-ink-3">{t('storageWizardScanPromptDesc')}</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false)
                    onScanCreated(createdStorage)
                  }}
                  className={adminButtonLightClass}
                >
                  <FolderSearch className="size-3.5" aria-hidden="true" />
                  {t('storageWizardScanNow')}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-line border-t bg-glass px-6 py-3.5 max-[400px]:px-4 max-[400px]:[&_button]:h-10 max-[400px]:[&_button]:px-2.5 max-[400px]:[&_svg]:hidden">
          {step === 'choose' ? (
            <>
              <span className="text-[12px] text-ink-3">{t('storageWizardChooseFootnote')}</span>
              <button type="button" className={adminButtonClass} onClick={() => onOpenChange(false)}>
                {t('cancel')}
              </button>
            </>
          ) : null}

          {step === 'connect' ? (
            <>
              <button type="button" className={adminButtonClass} onClick={() => setStep('choose')}>
                <AdminGlyph name="back" />
                {t('storageWizardBack')}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={testStatus.state === 'testing'}
                  onClick={() => void handleTestConnection()}
                  className={adminButtonClass}
                >
                  {testStatus.state === 'testing' ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <PlugZap className="size-3.5" aria-hidden="true" />
                  )}
                  {t('storageWizardTestConnection')}
                </button>
                <button type="button" onClick={handleContinueToLocation} className={adminButtonLightClass}>
                  {t('storageWizardNext')}
                  <AdminGlyph name="chev" />
                </button>
              </div>
            </>
          ) : null}

          {step === 'location' ? (
            <>
              <button type="button" className={adminButtonClass} disabled={saving} onClick={() => setStep('connect')}>
                <AdminGlyph name="back" />
                {t('storageWizardBack')}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSubmit()}
                className={adminButtonLightClass}
              >
                {saving ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                {t('storageWizardFinish')}
              </button>
            </>
          ) : null}

          {step === 'done' ? (
            <>
              <span />
              <button type="button" className={adminButtonClass} onClick={() => onOpenChange(false)}>
                {t('storageWizardDoneAction')}
              </button>
            </>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  )
}

function ProviderCard({ preset, onSelect }: { preset: StoragePreset; onSelect: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onSelect}
      className="group flex items-start gap-3 rounded-xl border border-line bg-ground p-3.5 text-left transition-colors hover:border-ink/25 hover:bg-glass-hover"
    >
      <GlyphTile name={preset.glyph} />
      <div className="min-w-0 flex-1">
        <b className="block truncate font-semibold text-[14px] text-ink">{t(preset.labelKey)}</b>
        <span className="mt-0.5 block text-[12px] text-ink-3 leading-snug">{t(preset.descKey)}</span>
      </div>
    </button>
  )
}

function ProviderGuideCard({ preset, oauthCallbackUrl }: { preset: StoragePreset; oauthCallbackUrl: string }) {
  const { t } = useTranslation()
  const isOAuth = preset.kind === 'google_drive' || preset.kind === 'onedrive' || preset.kind === 'aliyundrive'

  const guideConfig: Partial<
    Record<
      StoragePresetId,
      {
        titleKey: string
        consoleLabelKey?: string
        secondaryLabelKey?: string
        steps: readonly string[]
      }
    >
  > = {
    google_drive: {
      titleKey: 'storageWizardGdriveGuideTitle',
      consoleLabelKey: 'storageWizardGdriveConsoleLink',
      secondaryLabelKey: 'storageWizardGdriveApiLink',
      steps: ['storageWizardGdriveGuideStep1', 'storageWizardGdriveGuideStep2', 'storageWizardGdriveGuideStep3'],
    },
    onedrive: {
      titleKey: 'storageWizardOneDriveGuideTitle',
      consoleLabelKey: 'storageWizardOneDriveConsoleLink',
      steps: ['storageWizardOneDriveGuideStep1', 'storageWizardOneDriveGuideStep2', 'storageWizardOneDriveGuideStep3'],
    },
    aliyundrive: {
      titleKey: 'storageWizardAliyunDriveGuideTitle',
      consoleLabelKey: 'storageWizardAliyunDriveConsoleLink',
      steps: [
        'storageWizardAliyunDriveGuideStep1',
        'storageWizardAliyunDriveGuideStep2',
        'storageWizardAliyunDriveGuideStep3',
      ],
    },
    s3_r2: {
      titleKey: 'storageWizardR2GuideTitle',
      consoleLabelKey: 'storageWizardR2ConsoleLink',
      secondaryLabelKey: 'storageWizardR2TokenLink',
      steps: ['storageWizardR2GuideStep1', 'storageWizardR2GuideStep2', 'storageWizardR2GuideStep3'],
    },
    s3_b2: {
      titleKey: 'storageWizardB2GuideTitle',
      consoleLabelKey: 'storageWizardB2ConsoleLink',
      secondaryLabelKey: 'storageWizardB2KeyLink',
      steps: ['storageWizardB2GuideStep1', 'storageWizardB2GuideStep2', 'storageWizardB2GuideStep3'],
    },
    s3_aws: {
      titleKey: 'storageWizardAwsGuideTitle',
      consoleLabelKey: 'storageWizardAwsConsoleLink',
      secondaryLabelKey: 'storageWizardAwsIamLink',
      steps: ['storageWizardAwsGuideStep1', 'storageWizardAwsGuideStep2', 'storageWizardAwsGuideStep3'],
    },
    s3_oss: {
      titleKey: 'storageWizardOssGuideTitle',
      consoleLabelKey: 'storageWizardOssConsoleLink',
      secondaryLabelKey: 'storageWizardOssRamLink',
      steps: ['storageWizardOssGuideStep1', 'storageWizardOssGuideStep2', 'storageWizardOssGuideStep3'],
    },
    s3_cos: {
      titleKey: 'storageWizardCosGuideTitle',
      consoleLabelKey: 'storageWizardCosConsoleLink',
      secondaryLabelKey: 'storageWizardCosCamLink',
      steps: ['storageWizardCosGuideStep1', 'storageWizardCosGuideStep2', 'storageWizardCosGuideStep3'],
    },
    s3_minio: {
      titleKey: 'storageWizardMinioGuideTitle',
      consoleLabelKey: 'storageWizardMinioDocsLink',
      steps: ['storageWizardMinioGuideStep1', 'storageWizardMinioGuideStep2', 'storageWizardMinioGuideStep3'],
    },
    s3_other: {
      titleKey: 'storageWizardS3OtherGuideTitle',
      steps: ['storageWizardS3OtherGuideStep1', 'storageWizardS3OtherGuideStep2'],
    },
  }

  const config = guideConfig[preset.id]
  if (!config) return null

  return (
    <div className="rounded-xl border border-line bg-glass p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-[13px] text-ink">{t(config.titleKey)}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {preset.consoleUrl && config.consoleLabelKey ? (
            <a
              href={preset.consoleUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2.5 py-1 font-semibold text-[11px] text-ink hover:bg-ink/20"
            >
              {t(config.consoleLabelKey)}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          ) : null}
          {preset.secondaryConsoleUrl && config.secondaryLabelKey ? (
            <a
              href={preset.secondaryConsoleUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2.5 py-1 font-semibold text-[11px] text-ink hover:bg-ink/20"
            >
              {t(config.secondaryLabelKey)}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          ) : null}
        </div>
      </div>

      <ol className="mt-2.5 list-decimal space-y-1 pl-4 text-[12px] text-ink-2 leading-relaxed">
        {config.steps.map((stepKey) => (
          <li key={stepKey}>{t(stepKey)}</li>
        ))}
      </ol>

      {isOAuth ? (
        <div className="mt-3 border-line border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[12px] text-ink-2">{t('storageWizardCallbackUrl')}</span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(oauthCallbackUrl)
                toast.success(t('storageWizardCopied'))
              }}
              className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2 py-1 font-semibold text-[11px] text-ink hover:bg-ink/20"
            >
              <Copy className="size-3" aria-hidden="true" />
              {t('storageWizardCopy')}
            </button>
          </div>
          <code className="mt-1.5 block truncate rounded-md bg-ground px-2.5 py-1.5 font-mono text-[11px] text-ink-2">
            {oauthCallbackUrl}
          </code>
        </div>
      ) : null}
    </div>
  )
}

function LocationOptionCard({
  selected,
  badge,
  title,
  description,
  onClick,
}: {
  selected: boolean
  badge?: string
  title: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
        selected ? 'border-ink/40 bg-glass-hover' : 'border-line bg-ground hover:border-ink/20 hover:bg-glass',
      )}
    >
      <div className="flex w-full items-center justify-between gap-1.5">
        <b className="font-semibold text-[13px] text-ink">{title}</b>
        {badge ? (
          <span className="rounded-full bg-brand px-1.5 py-0.5 font-semibold text-[10px] text-brand-ink">{badge}</span>
        ) : null}
      </div>
      <span className="mt-1 text-[12px] text-ink-3 leading-snug">{description}</span>
    </button>
  )
}

function WizardField({
  label,
  error,
  hint,
  children,
}: {
  label: string
  error?: string
  hint?: ReactNode
  children: ReactNode
}) {
  return (
    <div>
      <span className="mb-1.5 block font-medium text-[12px] text-ink-3 uppercase tracking-[0.08em]">{label}</span>
      {children}
      {error ? (
        <p className="mt-1 text-[12px] text-danger">{error}</p>
      ) : hint ? (
        <p className="mt-1 text-[12px] text-ink-3">{hint}</p>
      ) : null}
    </div>
  )
}

function SecretInput({
  value,
  show,
  onToggle,
  onChange,
  placeholder,
}: {
  value: string
  show: boolean
  onToggle: () => void
  onChange: (value: string) => void
  placeholder: string
}) {
  return (
    <div className="relative">
      <Input
        type={show ? 'text' : 'password'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="pr-9"
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={show ? 'Hide secret' : 'Show secret'}
        onClick={onToggle}
        className="absolute top-1/2 right-2.5 -translate-y-1/2 text-ink-3 hover:text-ink"
      >
        {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </button>
    </div>
  )
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
