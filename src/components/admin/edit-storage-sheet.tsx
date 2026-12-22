import type {
  CookieCloudSummary,
  StorageCredentialsInput,
  StorageDirectoryKey,
  StorageHealth,
  StorageKind,
  StorageSummary,
} from '@shared/types/storage'
import { DRIVE_REAUTHORIZATION_MESSAGE, isSessionDrive } from '@shared/types/storage'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderSearch,
  KeyRound,
  LoaderCircle,
  PlugZap,
  Server,
} from 'lucide-react'
import type { FormEvent, ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdminGlyph, GlyphTile, STORAGE_GLYPHS } from '@/components/admin/admin-glyphs'
import { adminButtonClass, adminButtonLightClass, DotLabel } from '@/components/admin/admin-ui'
import { authorizeAliyunDrive } from '@/components/admin/aliyundrive-authorization'
import { AliyunDriveScanCard } from '@/components/admin/aliyundrive-scan'
import { FolderBrowser } from '@/components/admin/folder-browser'
import { authorizeGoogleDrive } from '@/components/admin/google-drive-authorization'
import { AuthorizationCancelled } from '@/components/admin/oauth-popup'
import { authorizeOneDrive } from '@/components/admin/onedrive-authorization'
import {
  buildStorageDirectoriesPatch,
  createStorageDirectoriesForm,
  StorageDirectoriesFields,
  type StorageDirectoriesForm,
  validateStorageDirectoriesForm,
} from '@/components/admin/storage-directories-fields'
import {
  ALIYUNDRIVE_DEFAULT_RELAY,
  type CapacityUnit,
  capacityBytesToInput,
  type DriveFieldsState,
  driveCredentials,
  driveCredentialsError,
  emptyDriveFields,
  parseCapacityInput,
} from '@/components/admin/storage-presets'
import { authorizeZpan } from '@/components/admin/zpan-authorization'
import { ConfirmDeleteButton } from '@/components/confirm-delete-button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { checkStorageHealth, deleteStorage, getStorage, updateStorage } from '@/lib/api'
import { DriveFields } from './drive-fields'
import { ProviderGuideCard } from './provider-guide-card'

const OFFICIAL_ZPAN_ENDPOINT = 'https://drive.zpan.space'

interface EditStorageFormState extends DriveFieldsState {
  name: string
  kind: StorageKind
  endpoint: string
  bucket: string
  region: string
  prefix: string
  folderPath: string
  directories: StorageDirectoriesForm
  capacityLimit: string
  capacityUnit: CapacityUnit
  accessKeyId: string
  secretAccessKey: string
  zpanAuthorization: string
  aliyunDriveAuthorization: string
  aliyunDriveRelay: string
  refreshToken: string
  forcePathStyle: boolean
  isDefault: boolean
  isEnabled: boolean
}

function fromSummary(item: StorageSummary): EditStorageFormState {
  const capacity = capacityBytesToInput(item.capacityBytes)
  return {
    name: item.name,
    kind: item.kind,
    endpoint: item.endpoint,
    bucket: item.bucket,
    region: item.region,
    prefix: item.prefix ?? '',
    folderPath: item.folderPath ?? '',
    directories: createStorageDirectoriesForm(item.directories),
    capacityLimit: capacity.value,
    capacityUnit: capacity.unit,
    accessKeyId: '',
    secretAccessKey: '',
    zpanAuthorization: '',
    aliyunDriveAuthorization: '',
    aliyunDriveRelay: ALIYUNDRIVE_DEFAULT_RELAY,
    ...emptyDriveFields,
    ...(item.kind === 'baidu'
      ? {
          baiduMode: 'openlist' as const,
          baiduRelay: ALIYUNDRIVE_DEFAULT_RELAY,
          baiduAccessToken: '',
          baiduRefreshToken: '',
        }
      : {}),
    refreshToken: '',
    forcePathStyle: item.forcePathStyle,
    isDefault: item.isDefault,
    isEnabled: item.isEnabled,
  }
}

function buildCredentialsPatch(
  form: EditStorageFormState,
  connectionOpen: boolean,
): Partial<StorageCredentialsInput> | undefined {
  const patch: Partial<StorageCredentialsInput> = {}
  if (form.kind === 's3') {
    if (form.accessKeyId.trim()) patch.accessKeyId = form.accessKeyId.trim()
    if (form.secretAccessKey.trim()) patch.secretAccessKey = form.secretAccessKey.trim()
  } else if (form.kind === 'zpan') {
    if (form.zpanAuthorization) patch.authorization = form.zpanAuthorization
  } else if (form.kind === 'aliyundrive') {
    if (form.aliyunDriveAuthorization) patch.authorization = form.aliyunDriveAuthorization
  } else if (isSessionDrive(form.kind)) {
    if (connectionOpen) Object.assign(patch, driveCredentials(form.kind, form))
  } else {
    if (form.clientId.trim()) patch.clientId = form.clientId.trim()
    if (form.clientSecret.trim()) patch.clientSecret = form.clientSecret.trim()
    if (form.refreshToken.trim()) patch.refreshToken = form.refreshToken.trim()
  }
  return Object.keys(patch).length > 0 ? patch : undefined
}

function storageKindLabel(kind: StorageKind, t: (key: string) => string): string {
  if (isSessionDrive(kind)) return t(`storageDrive_${kind}`)
  if (kind === 's3') return t('storageKindS3')
  if (kind === 'zpan') return t('storageKindZpan')
  if (kind === 'google_drive') return t('storageKindGoogleDrive')
  if (kind === 'aliyundrive') return t('storageKindAliyunDrive')
  return t('storageKindOneDrive')
}

function displayHost(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    return new URL(trimmed).host
  } catch {
    return trimmed
  }
}

function isOfficialZpan(endpoint: string): boolean {
  const normalized = endpoint.trim().replace(/\/+$/u, '')
  return !normalized || normalized === OFFICIAL_ZPAN_ENDPOINT
}

function normalizeGoogleDriveBucket(bucket: string): string {
  const trimmed = bucket.trim()
  return trimmed === '' || trimmed === 'root' ? 'root' : trimmed
}

function normalizeFolderPrefix(prefix: string): string {
  return prefix.replace(/^[\s/]+|[\s/]+$/gu, '')
}

function sameFolder(kind: StorageKind, form: EditStorageFormState, current: StorageSummary): boolean {
  if (kind === 'google_drive') {
    return normalizeGoogleDriveBucket(form.bucket) === normalizeGoogleDriveBucket(current.bucket)
  }
  return normalizeFolderPrefix(form.prefix) === normalizeFolderPrefix(current.prefix ?? '')
}

function resolveCloudFolderDisplay(
  form: EditStorageFormState,
  t: (key: string) => string,
): { label: string; isRoot: boolean } {
  if (form.kind === 'google_drive') {
    const isRoot = !form.bucket.trim() || form.bucket.trim() === 'root'
    if (isRoot) return { label: t('storageEditFolderRoot'), isRoot: true }
    const clean = form.folderPath.trim().replace(/^\/+|\/+$/gu, '')
    return { label: clean ? `/${clean}` : t('storageEditFolderSelected'), isRoot: false }
  }
  const clean = form.prefix.trim().replace(/^\/+|\/+$/gu, '')
  if (!clean) return { label: t('storageEditFolderRoot'), isRoot: true }
  return { label: `/${clean}`, isRoot: false }
}

export function EditStorageSheet({
  storage,
  existingStorages = [],
  cookieCloud,
  onOpenCookieCloud,
  open,
  onOpenChange,
  holdsFiles,
  onUpdated,
  onDeleted,
  onHealthChecked,
}: {
  storage: StorageSummary | null
  existingStorages?: StorageSummary[]
  cookieCloud?: CookieCloudSummary
  onOpenCookieCloud?: () => void
  open: boolean
  onOpenChange: (open: boolean) => void
  holdsFiles: boolean
  onUpdated: (item: StorageSummary) => void
  onDeleted: (storageId: string) => void
  onHealthChecked: (storageId: string, health: StorageHealth) => void
}) {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [etag, setEtag] = useState<string | null>(null)
  const [current, setCurrent] = useState<StorageSummary | null>(storage)
  const [form, setForm] = useState<EditStorageFormState | null>(() => (storage ? fromSummary(storage) : null))
  const [showSecret, setShowSecret] = useState(false)
  const [browseOpen, setBrowseOpen] = useState(false)
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [capacityError, setCapacityError] = useState<string | null>(null)
  const [dirErrors, setDirErrors] = useState<Partial<Record<StorageDirectoryKey, string>>>({})
  const [dirConflictError, setDirConflictError] = useState<string | null>(null)
  const [oauthPending, setOauthPending] = useState(false)
  const [oauthAccount, setOauthAccount] = useState<string | null>(null)
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [driveError, setDriveError] = useState<string>()
  const [submitError, setSubmitError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !storage) return
    let active = true
    setCurrent(storage)
    setForm(fromSummary(storage))
    setLoading(true)
    setShowSecret(false)
    setBrowseOpen(false)
    setConnectionOpen(storage.kind === 'zpan' && !isOfficialZpan(storage.endpoint))
    setCapacityError(null)
    setDirErrors({})
    setDirConflictError(null)
    setOauthPending(false)
    setOauthAccount(null)
    setOauthError(null)
    setSubmitError(null)
    setDriveError(undefined)

    getStorage(storage.id)
      .then(({ item, etag: nextEtag }) => {
        if (!active) return
        setCurrent(item)
        setEtag(nextEtag)
        setForm(fromSummary(item))
        setConnectionOpen(item.kind === 'zpan' && !isOfficialZpan(item.endpoint))
      })
      .catch((error) => {
        if (!active) return
        toast.error(error instanceof Error ? error.message : t('storagesLoadFailed'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [open, storage, t])

  function updateForm(patch: Partial<EditStorageFormState>) {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev))
    setSubmitError(null)
    setDriveError(undefined)
  }

  async function handleCheckHealth() {
    if (!current) return
    setChecking(true)
    try {
      const health = await checkStorageHealth(current.id)
      setCurrent((prev) =>
        prev
          ? {
              ...prev,
              healthStatus: health.status,
              healthMessage: health.message,
              healthCheckedAt: health.checkedAt,
            }
          : prev,
      )
      onHealthChecked(current.id, health)
      toast.success(t('storageHealthChecked'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('storageHealthCheckFailed'))
    } finally {
      setChecking(false)
    }
  }

  async function handleZpanReauthorize() {
    if (!form) return
    setOauthError(null)
    setOauthPending(true)
    try {
      const result = await authorizeZpan(form.endpoint.trim())
      updateForm({ zpanAuthorization: result.authorization })
    } catch (error) {
      if (!(error instanceof AuthorizationCancelled)) {
        setOauthError(error instanceof Error ? error.message : t('storageHealthCheckFailed'))
      }
    } finally {
      setOauthPending(false)
    }
  }

  async function handleOAuthReauthorize() {
    if (!form) return
    const secretRequired = form.kind === 'google_drive' || form.kind === 'aliyundrive'
    if (!form.clientId.trim() || (secretRequired && !form.clientSecret.trim())) {
      setOauthError(t('storageEditOAuthNeedsClient'))
      return
    }
    setOauthError(null)
    setOauthPending(true)
    try {
      if (form.kind === 'aliyundrive') {
        const granted = await authorizeAliyunDrive({
          clientId: form.clientId.trim(),
          clientSecret: form.clientSecret.trim(),
        })
        setOauthAccount(granted.account)
        updateForm({ aliyunDriveAuthorization: granted.authorization })
        return
      }
      const granted =
        form.kind === 'google_drive'
          ? await authorizeGoogleDrive({ clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim() })
          : await authorizeOneDrive({
              clientId: form.clientId.trim(),
              ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
            })
      setOauthAccount(granted.account)
      updateForm({ refreshToken: granted.refreshToken })
    } catch (error) {
      if (!(error instanceof AuthorizationCancelled)) {
        setOauthError(error instanceof Error ? error.message : t('storageHealthCheckFailed'))
      }
    } finally {
      setOauthPending(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!current || !etag || !form) return

    if (isSessionDrive(form.kind)) {
      const error = driveCredentialsError(form.kind, form, true)
      if (error) {
        setDriveError(t(error))
        return
      }
    }
    let capacityBytes: number | null | undefined
    if (form.kind === 's3') {
      const parsed = parseCapacityInput(form.capacityLimit, form.capacityUnit)
      if (!parsed.valid) {
        setCapacityError(t('storageCapacityLimitInvalid'))
        return
      }
      capacityBytes = parsed.bytes
    }
    setCapacityError(null)

    const dirCheck = validateStorageDirectoriesForm(form.directories, t)
    setDirErrors(dirCheck.fieldErrors)
    setDirConflictError(dirCheck.conflictError)
    if (Object.keys(dirCheck.fieldErrors).length > 0 || dirCheck.conflictError) return

    setSaving(true)
    setSubmitError(null)
    setDriveError(undefined)
    try {
      const credentials = buildCredentialsPatch(form, connectionOpen)
      const { item, etag: nextEtag } = await updateStorage(current.id, etag, {
        name: form.name.trim(),
        ...(form.endpoint.trim() ? { endpoint: form.endpoint.trim() } : {}),
        ...(form.bucket.trim() ? { bucket: form.bucket.trim() } : {}),
        ...(form.kind === 's3' ? { region: form.region.trim() || 'auto' } : {}),
        ...(form.kind !== 'google_drive' ? { prefix: form.prefix.trim() || null } : {}),
        ...(form.kind === 'google_drive'
          ? { folderPath: form.bucket.trim() === 'root' ? null : form.folderPath.trim() || null }
          : {}),
        directories: buildStorageDirectoriesPatch(form.directories),
        ...(form.kind === 's3' ? { capacityBytes } : {}),
        ...(form.kind === 's3' ? { forcePathStyle: form.forcePathStyle } : {}),
        isDefault: form.isDefault,
        isEnabled: form.isEnabled,
        ...(credentials ? { credentials } : {}),
      })
      setEtag(nextEtag)
      setCurrent(item)
      onUpdated(item)
      onOpenChange(false)
      toast.success(t('storageUpdated'))
    } catch (error) {
      const message = error instanceof Error ? error.message : t('storageUpdateFailed')
      setSubmitError(message)
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!current) return
    try {
      await deleteStorage(current.id, etag ?? undefined)
      onDeleted(current.id)
      onOpenChange(false)
      toast.success(t('storageDeleted'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('storageDeleteFailed'))
    }
  }

  const credentialsPatch = form ? buildCredentialsPatch(form, connectionOpen) : undefined
  const cloudFolder = form && form.kind !== 's3' ? resolveCloudFolderDisplay(form, t) : null
  const folderChangeNotice =
    form && current && holdsFiles && !sameFolder(form.kind, form, current) ? (
      <p
        role="status"
        className="mt-3 flex gap-2 rounded-[10px] bg-glass p-3 text-[13px] text-in-flight leading-normal"
      >
        <AdminGlyph name="alert" className="mt-0.5 shrink-0" />
        <span>
          {t('storageEditFolderChangeNotice')}
          {form.kind === 'google_drive' ? ` ${t('storageEditFolderChangePlaybackNotice')}` : null}
        </span>
      </p>
    ) : null

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 bg-ground-raise p-0 sm:max-w-2xl lg:max-w-[740px] data-[side=right]:sm:max-w-2xl data-[side=right]:lg:max-w-[740px]"
      >
        <SheetHeader className="shrink-0 gap-3 border-line border-b px-6 pt-5 pb-4 sm:px-7">
          <div className="flex items-start justify-between gap-4 pr-10">
            <div className="flex min-w-0 items-center gap-3.5">
              {current ? <GlyphTile name={STORAGE_GLYPHS[current.kind]} /> : null}
              <div className="min-w-0">
                <SheetTitle className="truncate font-semibold text-[19px] text-ink tracking-[-0.02em]">
                  {current ? current.name : t('editStorage')}
                </SheetTitle>
                <SheetDescription className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-3">
                  <span>{current ? storageKindLabel(current.kind, t) : t('editStorageDescription')}</span>
                  {current ? (
                    <>
                      <span aria-hidden="true">·</span>
                      {checking ? (
                        <DotLabel tone="off">{t('storageChecking')}</DotLabel>
                      ) : current.healthStatus === 'online' ? (
                        <DotLabel tone="ok">{t('storageHealthy')}</DotLabel>
                      ) : current.healthStatus === 'offline' ? (
                        <DotLabel tone="warn">
                          {t(
                            current.healthMessage === DRIVE_REAUTHORIZATION_MESSAGE
                              ? 'storageDriveNeedsAuthorization'
                              : 'storageUnreachable',
                          )}
                        </DotLabel>
                      ) : (
                        <DotLabel tone="off">{t('storageNotChecked')}</DotLabel>
                      )}
                    </>
                  ) : null}
                </SheetDescription>
              </div>
            </div>
            {current ? (
              <button
                type="button"
                disabled={checking || loading}
                onClick={() => void handleCheckHealth()}
                className={`${adminButtonClass} shrink-0`}
              >
                {checking ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <PlugZap className="size-3.5" aria-hidden="true" />
                )}
                {t('checkConnection')}
              </button>
            ) : null}
          </div>

          {current && !checking && current.healthStatus === 'offline' && current.healthMessage ? (
            <div className="flex items-center gap-2 rounded-xl border border-danger/25 bg-danger/10 px-3.5 py-2 text-[12px] text-danger">
              <AdminGlyph name="alert" className="shrink-0 text-danger" />
              <span className="min-w-0 break-words">{current.healthMessage}</span>
            </div>
          ) : null}
        </SheetHeader>

        {loading || !form || !current ? (
          <div className="flex flex-1 flex-col gap-4 px-6 py-6 sm:px-7">
            <Skeleton className="h-14 w-full rounded-xl" />
            <Skeleton className="h-28 w-full rounded-xl" />
            <Skeleton className="h-36 w-full rounded-xl" />
          </div>
        ) : (
          <form id="edit-storage-form" className="flex min-h-0 flex-1 flex-col" onSubmit={handleSubmit}>
            <div className="flex-1 space-y-7 overflow-y-auto px-6 py-6 sm:px-7">
              <EditSection title={t('storageEditSectionBasics')}>
                <EditField label={t('storageName')} htmlFor="edit-storage-name">
                  <Input
                    id="edit-storage-name"
                    value={form.name}
                    onChange={(event) => updateForm({ name: event.target.value })}
                    required
                  />
                </EditField>

                <div className="grid gap-3 sm:grid-cols-2">
                  <SwitchCard
                    id="edit-storage-is-default"
                    title={t('storageWizardSetDefaultTitle')}
                    description={t('storageWizardSetDefaultDesc')}
                    checked={form.isDefault}
                    onCheckedChange={(checked) => updateForm({ isDefault: checked })}
                  />
                  <SwitchCard
                    id="edit-storage-is-enabled"
                    title={t('enabled')}
                    description={t('storageEditEnabledDesc')}
                    checked={form.isEnabled}
                    onCheckedChange={(checked) => updateForm({ isEnabled: checked })}
                  />
                </div>
              </EditSection>

              <EditSection title={t('storageEditSectionLocation')}>
                {form.kind === 's3' ? (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <EditField label={t('storagePrefix')} htmlFor="edit-storage-prefix" hint={t('storagePrefixHint')}>
                      <Input
                        id="edit-storage-prefix"
                        value={form.prefix}
                        onChange={(event) => updateForm({ prefix: event.target.value })}
                        placeholder="media/"
                        className="font-mono mouse:text-[13px]"
                      />
                      {folderChangeNotice}
                    </EditField>

                    <EditField
                      label={t('storageCapacityLimit')}
                      hint={t('storageCapacityLimitHint')}
                      error={capacityError}
                    >
                      <div className="flex gap-2">
                        <Input
                          aria-label={t('storageCapacityLimit')}
                          type="number"
                          min="0"
                          step="any"
                          value={form.capacityLimit}
                          onChange={(event) => {
                            setCapacityError(null)
                            updateForm({ capacityLimit: event.target.value })
                          }}
                          placeholder={t('storageCapacityLimitPlaceholder')}
                          className="flex-1"
                        />
                        <Select
                          value={form.capacityUnit}
                          onValueChange={(value) => {
                            if (value === 'GB' || value === 'TB') {
                              setCapacityError(null)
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
                    </EditField>
                  </div>
                ) : cloudFolder ? (
                  <EditField label={t('storageEditFolderLabel')} hint={t('storageEditFolderHint')}>
                    <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-line bg-glass px-3.5 py-2.5">
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Folder className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                        <span className="truncate font-medium text-[14px] text-ink">{cloudFolder.label}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {!cloudFolder.isRoot ? (
                          <button
                            type="button"
                            onClick={() =>
                              updateForm(
                                form.kind === 'google_drive' ? { bucket: 'root', folderPath: '' } : { prefix: '' },
                              )
                            }
                            className="rounded-lg px-2 py-1 text-[12px] text-ink-3 transition-colors hover:bg-glass-hover hover:text-ink"
                          >
                            {t('storageEditUseRoot')}
                          </button>
                        ) : null}
                        <button type="button" onClick={() => setBrowseOpen((v) => !v)} className={adminButtonClass}>
                          <FolderSearch className="size-3.5" aria-hidden="true" />
                          {browseOpen ? t('storageEditHideBrowser') : t('storageWizardLocationBrowse')}
                        </button>
                      </div>
                    </div>
                    {folderChangeNotice}
                  </EditField>
                ) : null}

                {browseOpen && form.kind !== 's3' ? (
                  <FolderBrowser
                    storageId={current.id}
                    kind={form.kind}
                    endpoint={form.endpoint}
                    bucket={form.bucket}
                    credentials={credentialsPatch}
                    value={form.kind === 'google_drive' ? form.bucket : form.prefix}
                    valuePath={form.folderPath}
                    onSelect={({ locator, path }) =>
                      updateForm(
                        form.kind === 'google_drive'
                          ? { bucket: locator || 'root', folderPath: path.join(' / ') }
                          : { prefix: locator },
                      )
                    }
                    onAuthorization={(authorization) => updateForm({ zpanAuthorization: authorization })}
                  />
                ) : null}

                <StorageDirectoriesFields
                  value={form.directories}
                  prefix={form.kind === 'google_drive' ? form.folderPath : form.prefix}
                  onChange={(directories) => {
                    setDirErrors({})
                    setDirConflictError(null)
                    updateForm({ directories })
                  }}
                  fieldErrors={dirErrors}
                  conflictError={dirConflictError}
                />
              </EditSection>

              <EditSection title={t('storageEditSectionConnection')}>
                {form.kind === 's3' ? (
                  <div className="overflow-hidden rounded-2xl border border-line bg-glass">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-glass text-ink-2">
                          <Server className="size-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="truncate font-mono font-semibold text-[13px] text-ink">
                              {displayHost(form.endpoint) || form.endpoint}
                            </span>
                            {form.bucket ? (
                              <span className="rounded-md bg-glass px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
                                {form.bucket}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-ink-3">
                            <span>{form.region || 'auto'}</span>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 text-ready">
                              <Check className="size-3" aria-hidden="true" />
                              {t('storageEditCredentialsSaved')}
                            </span>
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setConnectionOpen((v) => !v)}
                        aria-expanded={connectionOpen}
                        className={adminButtonClass}
                      >
                        <KeyRound className="size-3.5" aria-hidden="true" />
                        {connectionOpen ? t('storageEditHideConnection') : t('storageEditChangeConnection')}
                      </button>
                    </div>

                    {connectionOpen ? (
                      <div className="flex flex-col gap-4 border-line border-t bg-ground/35 px-4 py-4">
                        <EditField label={t('endpoint')} htmlFor="edit-storage-endpoint">
                          <Input
                            id="edit-storage-endpoint"
                            type="url"
                            value={form.endpoint}
                            onChange={(event) => updateForm({ endpoint: event.target.value })}
                            className="font-mono mouse:text-[13px]"
                            required
                          />
                        </EditField>
                        <div className="grid gap-3.5 sm:grid-cols-2">
                          <EditField label={t('storageBucket')} htmlFor="edit-storage-s3-bucket">
                            <Input
                              id="edit-storage-s3-bucket"
                              value={form.bucket}
                              onChange={(event) => updateForm({ bucket: event.target.value })}
                              className="font-mono mouse:text-[13px]"
                              required
                            />
                          </EditField>
                          <EditField label={t('storageRegion')} htmlFor="edit-storage-region">
                            <Input
                              id="edit-storage-region"
                              value={form.region}
                              onChange={(event) => updateForm({ region: event.target.value })}
                              placeholder="auto"
                              className="font-mono mouse:text-[13px]"
                              required
                            />
                          </EditField>
                        </div>
                        <div className="grid gap-3.5 sm:grid-cols-2">
                          <EditField label={t('storageAccessKeyId')} htmlFor="edit-storage-ak">
                            <Input
                              id="edit-storage-ak"
                              value={form.accessKeyId}
                              onChange={(event) => updateForm({ accessKeyId: event.target.value })}
                              placeholder={t('leaveBlankToKeep')}
                              className="font-mono mouse:text-[13px]"
                            />
                          </EditField>
                          <EditField label={t('storageSecretAccessKey')} htmlFor="edit-storage-sk">
                            <div className="relative">
                              <Input
                                id="edit-storage-sk"
                                type={showSecret ? 'text' : 'password'}
                                value={form.secretAccessKey}
                                onChange={(event) => updateForm({ secretAccessKey: event.target.value })}
                                placeholder={t('leaveBlankToKeep')}
                                className="pr-9 font-mono mouse:text-[13px]"
                              />
                              <button
                                type="button"
                                aria-label={showSecret ? t('storageWizardHideSecret') : t('storageWizardShowSecret')}
                                onClick={() => setShowSecret((v) => !v)}
                                className="absolute inset-y-0 right-0 flex items-center px-2.5 text-ink-3 hover:text-ink"
                              >
                                {showSecret ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                              </button>
                            </div>
                          </EditField>
                        </div>
                        <SwitchCard
                          id="edit-storage-force-path-style"
                          title={t('storageForcePathStyle')}
                          description={t('storageEditForcePathStyleDesc')}
                          checked={form.forcePathStyle}
                          onCheckedChange={(checked) => updateForm({ forcePathStyle: checked })}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {form.kind === 'zpan' ? <ProviderGuideCard id={form.kind} /> : null}
                {form.kind === 'zpan' ? (
                  <div className="overflow-hidden rounded-2xl border border-line bg-glass">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                      <div className="min-w-0 flex-1">
                        <b className="block font-semibold text-[13px] text-ink">
                          {isOfficialZpan(form.endpoint)
                            ? t('storageEditOfficialZpan')
                            : displayHost(form.endpoint) || form.endpoint}
                        </b>
                        <span className="mt-0.5 block text-[12px] text-ink-3">
                          {oauthPending
                            ? t('storageWizardZpanAuthorizing')
                            : form.zpanAuthorization
                              ? t('storageZpanReauthorizeHint')
                              : t('storageWizardAuthorized')}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={oauthPending}
                        onClick={() => void handleZpanReauthorize()}
                        className={adminButtonClass}
                      >
                        {oauthPending ? (
                          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : form.zpanAuthorization ? (
                          <Check className="size-3.5 text-ready" aria-hidden="true" />
                        ) : null}
                        {t('storageWizardReauthorize')}
                      </button>
                    </div>
                    {oauthError ? <p className="px-4 pb-3 text-[12px] text-danger">{oauthError}</p> : null}

                    <div className="border-line border-t px-4 py-2.5">
                      <button
                        type="button"
                        onClick={() => setConnectionOpen((v) => !v)}
                        aria-expanded={connectionOpen}
                        className="inline-flex items-center gap-1.5 text-[12px] text-ink-3 transition-colors hover:text-ink"
                      >
                        {connectionOpen ? (
                          <ChevronDown className="size-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{t('storageEditCustomServer')}</span>
                      </button>
                      {connectionOpen ? (
                        <div className="mt-3 pb-1">
                          <EditField
                            label={t('storageZpanAddress')}
                            htmlFor="edit-storage-zpan-endpoint"
                            hint={t('storageZpanAddressHint')}
                          >
                            <Input
                              id="edit-storage-zpan-endpoint"
                              type="url"
                              value={form.endpoint}
                              onChange={(event) => updateForm({ endpoint: event.target.value, zpanAuthorization: '' })}
                              className="font-mono mouse:text-[13px]"
                              required
                            />
                          </EditField>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {isSessionDrive(form.kind) ? (
                  <div className="overflow-hidden rounded-2xl border border-line bg-glass">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <b className="font-semibold text-[13px] text-ink">{storageKindLabel(form.kind, t)}</b>
                          <span className="inline-flex items-center gap-1 text-[12px] text-ready">
                            <Check className="size-3" aria-hidden="true" />
                            {t('storageEditCredentialsSaved')}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setConnectionOpen((v) => !v)}
                        aria-expanded={connectionOpen}
                        className={adminButtonClass}
                      >
                        <KeyRound className="size-3.5" aria-hidden="true" />
                        {connectionOpen ? t('storageEditHideConnection') : t('storageEditUpdateCredentials')}
                      </button>
                    </div>
                    {connectionOpen ? (
                      <div className="flex flex-col gap-4 border-line border-t bg-ground/35 px-4 py-4">
                        <DriveFields
                          kind={form.kind}
                          value={form}
                          cookieCloud={cookieCloud}
                          cookieCloudTaken={existingStorages.some(
                            (item) =>
                              item.id !== current?.id &&
                              item.kind === form.kind &&
                              Boolean(
                                item.cookieCloud ||
                                  item.kind === 'quark' ||
                                  item.kind === 'uc' ||
                                  item.kind === 'tianyi',
                              ),
                          )}
                          onOpenCookieCloud={onOpenCookieCloud}
                          onChange={updateForm}
                          error={driveError}
                          editing
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {form.kind === 'google_drive' || form.kind === 'onedrive' || form.kind === 'aliyundrive' ? (
                  <div className="overflow-hidden rounded-2xl border border-line bg-glass">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <b className="font-semibold text-[13px] text-ink">{storageKindLabel(form.kind, t)}</b>
                          <span className="inline-flex items-center gap-1 text-[12px] text-ready">
                            <Check className="size-3" aria-hidden="true" />
                            {oauthAccount
                              ? t('storageWizardAuthorizedAs', { account: oauthAccount })
                              : t('storageEditCredentialsSaved')}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setConnectionOpen((v) => !v)}
                        aria-expanded={connectionOpen}
                        className={adminButtonClass}
                      >
                        <KeyRound className="size-3.5" aria-hidden="true" />
                        {connectionOpen ? t('storageEditHideConnection') : t('storageEditUpdateCredentials')}
                      </button>
                    </div>

                    {connectionOpen ? (
                      <div className="flex flex-col gap-4 border-line border-t bg-ground/35 px-4 py-4">
                        {form.kind === 'aliyundrive' ? (
                          <>
                            <EditField
                              label={t('storageAliyunDriveRelay')}
                              htmlFor="edit-storage-aliyundrive-relay"
                              hint={t('storageAliyunDriveRelayHint')}
                            >
                              <Input
                                id="edit-storage-aliyundrive-relay"
                                value={form.aliyunDriveRelay}
                                onChange={(event) => updateForm({ aliyunDriveRelay: event.target.value })}
                                className="font-mono mouse:text-[13px]"
                              />
                            </EditField>
                            <AliyunDriveScanCard
                              relay={form.aliyunDriveRelay}
                              authorized={Boolean(form.aliyunDriveAuthorization)}
                              authorizedAccount={oauthAccount}
                              onRestart={() => setOauthError(null)}
                              onAuthorized={(result) => {
                                setOauthAccount(result.account)
                                updateForm({ aliyunDriveAuthorization: result.authorization })
                              }}
                            />
                            <span className="font-medium text-[12px] text-ink-3">{t('storageAliyunDriveOrApp')}</span>
                          </>
                        ) : null}
                        <ProviderGuideCard id={form.kind} />
                        <div className="grid gap-3.5 sm:grid-cols-2">
                          <EditField label={t('storageClientId')} htmlFor="edit-storage-client-id">
                            <Input
                              id="edit-storage-client-id"
                              value={form.clientId}
                              onChange={(event) => updateForm({ clientId: event.target.value })}
                              placeholder={t('leaveBlankToKeep')}
                              className="font-mono mouse:text-[13px]"
                            />
                          </EditField>
                          <EditField
                            label={t('storageClientSecret')}
                            htmlFor="edit-storage-client-secret"
                            hint={form.kind === 'onedrive' ? t('storageWizardOptional') : undefined}
                          >
                            <div className="relative">
                              <Input
                                id="edit-storage-client-secret"
                                type={showSecret ? 'text' : 'password'}
                                value={form.clientSecret}
                                onChange={(event) => updateForm({ clientSecret: event.target.value })}
                                placeholder={t('leaveBlankToKeep')}
                                className="pr-9 font-mono mouse:text-[13px]"
                              />
                              <button
                                type="button"
                                aria-label={showSecret ? t('storageWizardHideSecret') : t('storageWizardShowSecret')}
                                onClick={() => setShowSecret((v) => !v)}
                                className="absolute inset-y-0 right-0 flex items-center px-2.5 text-ink-3 hover:text-ink"
                              >
                                {showSecret ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                              </button>
                            </div>
                          </EditField>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-glass px-3.5 py-3">
                          <div className="min-w-0 flex-1">
                            <b className="block font-semibold text-[13px] text-ink">
                              {form.kind === 'google_drive'
                                ? t('storageWizardAuthorizeGoogle')
                                : form.kind === 'aliyundrive'
                                  ? t('storageWizardAuthorizeAliyunDrive')
                                  : t('storageWizardAuthorizeMicrosoft')}
                            </b>
                            <span className="mt-0.5 block text-[12px] text-ink-3">
                              {oauthAccount
                                ? t('storageWizardAuthorizedAs', { account: oauthAccount })
                                : form.refreshToken || form.aliyunDriveAuthorization
                                  ? t('storageWizardAuthorized')
                                  : t('storageEditReauthorizeHint')}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={oauthPending}
                            onClick={() => void handleOAuthReauthorize()}
                            className={adminButtonClass}
                          >
                            {oauthPending ? (
                              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                            ) : null}
                            {t('storageWizardReauthorize')}
                          </button>
                        </div>
                        {oauthError ? <p className="text-[12px] text-danger">{oauthError}</p> : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </EditSection>

              {submitError ? (
                <div className="flex items-center gap-2 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[13px] text-danger">
                  <AdminGlyph name="alert" className="text-danger" />
                  <span>{submitError}</span>
                </div>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center justify-between gap-2 border-line border-t bg-glass px-6 py-4 sm:px-7">
              <ConfirmDeleteButton
                label={t('delete')}
                title={t('deleteConfirmTitle')}
                description={t('deleteStorageConfirmDescription', { name: form.name })}
                onConfirm={handleDelete}
              />
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  className={adminButtonClass}
                  disabled={saving}
                  onClick={() => onOpenChange(false)}
                >
                  {t('cancel')}
                </button>
                <button type="submit" disabled={saving} className={adminButtonLightClass}>
                  {saving ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  {t('saveChanges')}
                </button>
              </div>
            </div>
          </form>
        )}
      </SheetContent>
    </Sheet>
  )
}

function EditSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3.5">
      <h3 className="font-semibold text-[12px] text-ink-3 uppercase tracking-[0.08em]">{title}</h3>
      <div className="flex flex-col gap-3.5">{children}</div>
    </section>
  )
}

function EditField({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string
  error?: string | null
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="font-medium text-[12px] text-ink-3 uppercase tracking-[0.08em]">
        {label}
      </label>
      {children}
      {hint ? <p className="text-[12px] text-ink-3 leading-relaxed">{hint}</p> : null}
      {error ? <p className="text-[12px] text-danger">{error}</p> : null}
    </div>
  )
}

function SwitchCard({
  id,
  title,
  description,
  checked,
  onCheckedChange,
}: {
  id: string
  title: string
  description: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-glass px-4 py-3">
      <div className="min-w-0">
        <label htmlFor={id} className="block cursor-pointer font-semibold text-[13px] text-ink">
          {title}
        </label>
        <span className="mt-0.5 block text-[12px] text-ink-3">{description}</span>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}
