import {
  DRIVE_ORIGINS,
  isCookieCloudPrimaryDrive,
  isDeviceDrive,
  isSessionDrive,
  SESSION_DRIVE_KINDS,
  type SessionDriveKind,
  type StorageCredentialsInput,
  type StorageInput,
  type StorageKind,
} from '@shared/types/storage'
import { type AdminGlyphName, STORAGE_GLYPHS } from './admin-glyphs'
import {
  buildStorageDirectoriesCreate,
  createStorageDirectoriesForm,
  type StorageDirectoriesForm,
} from './storage-directories-fields'

export type StoragePresetId =
  | 'zpan'
  | 'google_drive'
  | 'onedrive'
  | 'aliyundrive'
  | SessionDriveKind
  | 's3_r2'
  | 's3_b2'
  | 's3_aws'
  | 's3_oss'
  | 's3_cos'
  | 's3_minio'
  | 's3_other'

export type StoragePresetGroup = 'drive' | 'object'

export interface StoragePreset {
  id: StoragePresetId
  kind: StorageKind
  group: StoragePresetGroup
  glyph: AdminGlyphName
  labelKey: string
  descKey: string
  defaultName: string
  defaultEndpoint: string
  defaultBucket: string
  defaultRegion: string
  defaultForcePathStyle: boolean
  regionSuggestions?: readonly string[]
  consoleUrl?: string
  secondaryConsoleUrl?: string
}

const driveNames: Record<SessionDriveKind, string> = {
  quark: '夸克网盘',
  uc: 'UC 网盘',
  '115': '115 网盘',
  baidu: '百度网盘',
  '123pan': '123 云盘',
  tianyi: '天翼云盘',
  mobile: '移动云盘',
  pikpak: 'PikPak',
  guangya: '光鸭云盘',
}

const driveConsoles: Partial<Record<SessionDriveKind, Pick<StoragePreset, 'consoleUrl' | 'secondaryConsoleUrl'>>> = {
  '115': { consoleUrl: 'https://open.115.com/' },
  baidu: {
    consoleUrl: 'https://pan.baidu.com/union/console/applist',
    secondaryConsoleUrl: 'https://pan.baidu.com/union/doc/使用入门/创建应用/',
  },
  '123pan': { consoleUrl: 'https://yun.123pan.cn/developer' },
  guangya: { consoleUrl: 'https://www.guangyapan.com/#/app/token' },
  mobile: {
    consoleUrl: 'https://open.yun.139.com/open/index.html',
    secondaryConsoleUrl: 'https://open.yun.139.com/open/index.html#/help-document-new/index?type=API',
  },
  pikpak: {
    consoleUrl: 'https://mypikpak.com/drive/account/basic',
    secondaryConsoleUrl:
      'https://mypikpak.com/zh-CN/help-center/connected_apps/personal_access_tokens/create_personal_access_token',
  },
  quark: { consoleUrl: 'https://pan.quark.cn' },
  uc: { consoleUrl: 'https://drive.uc.cn' },
  tianyi: { consoleUrl: 'https://cloud.189.cn' },
}

function drivePreset(kind: SessionDriveKind): StoragePreset {
  return {
    id: kind,
    kind,
    group: 'drive',
    glyph: STORAGE_GLYPHS[kind],
    labelKey: `storageDrive_${kind}`,
    descKey:
      kind === 'pikpak'
        ? 'storageDrivePat'
        : kind === 'uc' || kind === 'tianyi' || kind === 'quark'
          ? 'storageDriveCookieCloudDesc'
          : kind === '123pan' || kind === 'mobile'
            ? 'storageDriveDualAuthDesc'
            : kind === 'baidu'
              ? 'storageDriveBaiduDesc'
              : 'storageDriveDeviceDesc',
    defaultName: driveNames[kind],
    defaultEndpoint: DRIVE_ORIGINS[kind],
    defaultBucket: '',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    ...driveConsoles[kind],
  }
}

export const STORAGE_PRESETS: readonly StoragePreset[] = [
  {
    id: 'zpan',
    kind: 'zpan',
    group: 'drive',
    glyph: 'zpan',
    labelKey: 'storagePresetZpan',
    descKey: 'storagePresetZpanDesc',
    defaultName: 'ZPan',
    defaultEndpoint: 'https://drive.zpan.space',
    defaultBucket: 'default',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    consoleUrl: 'https://drive.zpan.space',
  },
  {
    id: 'google_drive',
    kind: 'google_drive',
    group: 'drive',
    glyph: 'gdrive',
    labelKey: 'storagePresetGoogleDrive',
    descKey: 'storagePresetGoogleDriveDesc',
    defaultName: 'Google Drive',
    defaultEndpoint: 'https://www.googleapis.com',
    defaultBucket: 'root',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    secondaryConsoleUrl: 'https://console.cloud.google.com/apis/library/drive.googleapis.com',
  },
  {
    id: 'onedrive',
    kind: 'onedrive',
    group: 'drive',
    glyph: 'onedrive',
    labelKey: 'storagePresetOneDrive',
    descKey: 'storagePresetOneDriveDesc',
    defaultName: 'OneDrive',
    defaultEndpoint: 'https://graph.microsoft.com',
    defaultBucket: 'me/drive',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    consoleUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  },
  {
    id: 'aliyundrive',
    kind: 'aliyundrive',
    group: 'drive',
    glyph: 'aliyundrive',
    labelKey: 'storagePresetAliyunDrive',
    descKey: 'storagePresetAliyunDriveDesc',
    defaultName: '阿里云盘',
    defaultEndpoint: 'https://openapi.alipan.com',
    defaultBucket: 'resource',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    consoleUrl: 'https://www.alipan.com/developer',
  },
  ...SESSION_DRIVE_KINDS.map(drivePreset),
  {
    id: 's3_r2',
    kind: 's3',
    group: 'object',
    glyph: 'cloud',
    labelKey: 'storagePresetR2',
    descKey: 'storagePresetR2Desc',
    defaultName: 'Cloudflare R2',
    defaultEndpoint: '',
    defaultBucket: '',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    consoleUrl: 'https://dash.cloudflare.com/?to=/:account/r2/overview',
    secondaryConsoleUrl: 'https://dash.cloudflare.com/?to=/:account/r2/api-tokens',
  },
  {
    id: 's3_b2',
    kind: 's3',
    group: 'object',
    glyph: 'bucket',
    labelKey: 'storagePresetB2',
    descKey: 'storagePresetB2Desc',
    defaultName: 'Backblaze B2',
    defaultEndpoint: '',
    defaultBucket: '',
    defaultRegion: 'us-west-004',
    defaultForcePathStyle: true,
    consoleUrl: 'https://secure.backblaze.com/b2_buckets.htm',
    secondaryConsoleUrl: 'https://secure.backblaze.com/app_keys.htm',
  },
  {
    id: 's3_aws',
    kind: 's3',
    group: 'object',
    glyph: 'bucket',
    labelKey: 'storagePresetAws',
    descKey: 'storagePresetAwsDesc',
    defaultName: 'AWS S3',
    defaultEndpoint: 'https://s3.us-east-1.amazonaws.com',
    defaultBucket: '',
    defaultRegion: 'us-east-1',
    defaultForcePathStyle: false,
    regionSuggestions: ['us-east-1', 'us-west-2', 'ap-northeast-1', 'ap-southeast-1', 'eu-west-1'],
    consoleUrl: 'https://s3.console.aws.amazon.com/s3/buckets',
    secondaryConsoleUrl: 'https://console.aws.amazon.com/iam/home#/users',
  },
  {
    id: 's3_oss',
    kind: 's3',
    group: 'object',
    glyph: 'cloud',
    labelKey: 'storagePresetOss',
    descKey: 'storagePresetOssDesc',
    defaultName: '阿里云 OSS',
    defaultEndpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    defaultBucket: '',
    defaultRegion: 'oss-cn-hangzhou',
    defaultForcePathStyle: false,
    regionSuggestions: ['oss-cn-hangzhou', 'oss-cn-shanghai', 'oss-cn-beijing', 'oss-cn-shenzhen', 'oss-cn-hongkong'],
    consoleUrl: 'https://oss.console.aliyun.com/bucket',
    secondaryConsoleUrl: 'https://ram.console.aliyun.com/users',
  },
  {
    id: 's3_cos',
    kind: 's3',
    group: 'object',
    glyph: 'cloud',
    labelKey: 'storagePresetCos',
    descKey: 'storagePresetCosDesc',
    defaultName: '腾讯云 COS',
    defaultEndpoint: 'https://cos.ap-guangzhou.myqcloud.com',
    defaultBucket: '',
    defaultRegion: 'ap-guangzhou',
    defaultForcePathStyle: false,
    regionSuggestions: ['ap-guangzhou', 'ap-shanghai', 'ap-beijing', 'ap-hongkong', 'ap-singapore'],
    consoleUrl: 'https://console.cloud.tencent.com/cos/bucket',
    secondaryConsoleUrl: 'https://console.cloud.tencent.com/cam/capi',
  },
  {
    id: 's3_minio',
    kind: 's3',
    group: 'object',
    glyph: 'server',
    labelKey: 'storagePresetMinio',
    descKey: 'storagePresetMinioDesc',
    defaultName: 'MinIO',
    defaultEndpoint: 'http://localhost:9000',
    defaultBucket: '',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
    consoleUrl: 'https://min.io/docs/minio/linux/administration/identity-access-management/minio-user-management.html',
  },
  {
    id: 's3_other',
    kind: 's3',
    group: 'object',
    glyph: 'db',
    labelKey: 'storagePresetS3Other',
    descKey: 'storagePresetS3OtherDesc',
    defaultName: 'S3 Storage',
    defaultEndpoint: '',
    defaultBucket: '',
    defaultRegion: 'auto',
    defaultForcePathStyle: true,
  },
] as const

export function getStoragePreset(id: StoragePresetId): StoragePreset {
  return STORAGE_PRESETS.find((preset) => preset.id === id) ?? STORAGE_PRESETS[0]!
}

export function isRegionDrivenPreset(presetId: StoragePresetId): boolean {
  return presetId === 's3_aws' || presetId === 's3_oss' || presetId === 's3_cos'
}

export function buildR2Endpoint(accountId: string): string {
  const cleaned = accountId
    .trim()
    .replace(/^https?:\/\//iu, '')
    .replace(/\.r2\.cloudflarestorage\.com.*$/iu, '')
  return cleaned ? `https://${cleaned}.r2.cloudflarestorage.com` : ''
}

export function buildRegionEndpoint(presetId: StoragePresetId, region: string): string {
  const cleaned = region.trim()
  if (presetId === 's3_aws') return `https://s3.${cleaned || 'us-east-1'}.amazonaws.com`
  if (presetId === 's3_oss') return `https://${cleaned || 'oss-cn-hangzhou'}.aliyuncs.com`
  if (presetId === 's3_cos') return `https://cos.${cleaned || 'ap-guangzhou'}.myqcloud.com`
  return ''
}

export function extractB2Region(endpoint: string): string | null {
  const match = /s3\.([a-z0-9-]+)\.backblazeb2\.com/iu.exec(endpoint)
  return match ? match[1]! : null
}

export const CAPACITY_UNIT_BYTES = {
  GB: 1024 ** 3,
  TB: 1024 ** 4,
} as const

export type CapacityUnit = keyof typeof CAPACITY_UNIT_BYTES

export function capacityBytesToInput(bytes: number | null | undefined): { value: string; unit: CapacityUnit } {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) {
    return { value: '', unit: 'GB' }
  }
  if (bytes >= CAPACITY_UNIT_BYTES.TB) {
    const roundedTb = Number((bytes / CAPACITY_UNIT_BYTES.TB).toFixed(2))
    if (Math.round(roundedTb * CAPACITY_UNIT_BYTES.TB) === bytes) {
      return { value: String(roundedTb), unit: 'TB' }
    }
  }
  const gb = bytes / CAPACITY_UNIT_BYTES.GB
  return { value: String(Number(gb.toFixed(3))), unit: 'GB' }
}

export function parseCapacityInput(value: string, unit: CapacityUnit): { bytes: number | null; valid: boolean } {
  const trimmed = value.trim()
  if (!trimmed) return { bytes: null, valid: true }
  const amount = Number(trimmed)
  if (!Number.isFinite(amount) || amount <= 0) return { bytes: null, valid: false }
  const bytes = Math.round(amount * CAPACITY_UNIT_BYTES[unit])
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return { bytes: null, valid: false }
  return { bytes, valid: true }
}

export type WizardLocationMode = 'root' | 'app-folder' | 'custom'

export interface DriveFieldsState {
  openListAccess?: string
  openListRefresh?: string
  baiduMode?: 'openlist' | 'app'
  baiduRelay?: string
  baiduAccessToken?: string
  baiduRefreshToken?: string
  useCookieCloud?: boolean
  appKey: string
  personalAccessToken: string
  driveAuthorization: string
  clientId: string
  clientSecret: string
}

export const emptyDriveFields: DriveFieldsState = {
  appKey: '',
  personalAccessToken: '',
  driveAuthorization: '',
  clientId: '',
  clientSecret: '',
}

export function isUsingCookieCloud(kind: SessionDriveKind, form: DriveFieldsState): boolean {
  if (!isCookieCloudPrimaryDrive(kind)) return false
  if (kind === 'uc' || kind === 'tianyi' || kind === 'quark') return true
  return Boolean(form.useCookieCloud)
}

export function driveCredentialsError(kind: SessionDriveKind, form: DriveFieldsState, editing = false) {
  if (isUsingCookieCloud(kind, form)) return
  if (isDeviceDrive(kind)) {
    if (
      !form.driveAuthorization &&
      (!editing ||
        form.clientId.trim() ||
        form.clientSecret.trim() ||
        form.appKey.trim() ||
        form.openListAccess ||
        form.openListRefresh ||
        form.baiduAccessToken?.trim() ||
        form.baiduRefreshToken?.trim())
    )
      return 'storageDriveSignInRequired'
    return
  }
  if (kind === '123pan') {
    if (editing && !form.clientId.trim() && !form.clientSecret.trim()) return
    if (!form.clientId.trim() || !form.clientSecret.trim()) return 'storageWizardFieldRequired'
    return
  }
  if (kind === 'pikpak') return !editing && !form.personalAccessToken.trim() ? 'storageWizardFieldRequired' : undefined
  if (!editing) return 'storageDriveUnavailable'
}

export function plainFolderPath(path: string | null | undefined): string {
  return (path ?? '')
    .split('/')
    .map((name) => name.trim())
    .filter(Boolean)
    .join('/')
}

export function driveCredentials(kind: SessionDriveKind, form: DriveFieldsState): StorageCredentialsInput {
  if (isUsingCookieCloud(kind, form)) return { cookieCloud: true }
  if (isDeviceDrive(kind) && form.driveAuthorization) return { authorization: form.driveAuthorization }
  if (kind === '123pan' && form.clientId.trim() && form.clientSecret.trim())
    return { clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim() }
  if (kind === 'pikpak' && form.personalAccessToken.trim())
    return { personalAccessToken: form.personalAccessToken.trim() }
  return {}
}

export interface WizardFormState extends DriveFieldsState {
  presetId: StoragePresetId
  name: string
  r2AccountId: string
  endpoint: string
  endpointOverridden: boolean
  bucket: string
  region: string
  prefix: string
  directories: StorageDirectoriesForm
  folderPath: string
  locationMode: WizardLocationMode
  capacityLimit: string
  capacityUnit: CapacityUnit
  accessKeyId: string
  secretAccessKey: string
  zpanAuthorization: string
  aliyunDriveAuthorization: string
  aliyunDriveMode: 'scan' | 'app'
  aliyunDriveRelay: string
  refreshToken: string
  tenantId: string
  forcePathStyle: boolean
  isDefault: boolean
}

export const ALIYUNDRIVE_DEFAULT_RELAY = 'https://api.oplist.org'

export function createWizardForm(presetId: StoragePresetId, isDefault: boolean): WizardFormState {
  const preset = getStoragePreset(presetId)
  return {
    presetId,
    name: preset.defaultName,
    r2AccountId: '',
    endpoint: preset.defaultEndpoint,
    endpointOverridden: false,
    bucket: preset.defaultBucket,
    region: preset.defaultRegion,
    prefix: '',
    directories: createStorageDirectoriesForm(),
    folderPath: '',
    locationMode: preset.kind === 'google_drive' ? 'root' : 'app-folder',
    capacityLimit: '',
    capacityUnit: 'GB',
    accessKeyId: '',
    secretAccessKey: '',
    zpanAuthorization: '',
    aliyunDriveAuthorization: '',
    aliyunDriveMode: 'scan',
    aliyunDriveRelay: ALIYUNDRIVE_DEFAULT_RELAY,
    ...emptyDriveFields,
    ...(preset.kind === 'baidu'
      ? {
          baiduMode: 'openlist' as const,
          baiduRelay: ALIYUNDRIVE_DEFAULT_RELAY,
          baiduAccessToken: '',
          baiduRefreshToken: '',
        }
      : {}),
    useCookieCloud: isCookieCloudPrimaryDrive(preset.kind),
    refreshToken: '',
    tenantId: '',
    forcePathStyle: preset.defaultForcePathStyle,
    isDefault,
  }
}

export function resolveWizardEndpoint(form: WizardFormState): string {
  if (form.presetId === 's3_r2' && !form.endpointOverridden) {
    return buildR2Endpoint(form.r2AccountId)
  }
  if (isRegionDrivenPreset(form.presetId) && !form.endpointOverridden) {
    return buildRegionEndpoint(form.presetId, form.region)
  }
  return form.endpoint.trim()
}

export function resolveWizardPrefix(form: WizardFormState): string | null {
  const preset = getStoragePreset(form.presetId)
  if (preset.kind === 'google_drive') return null
  if (form.locationMode === 'root') return null
  if (form.locationMode === 'app-folder') return 'Airtrove'
  const cleaned = form.prefix.trim().replace(/^\/+|\/+$/gu, '')
  return cleaned || null
}

export function buildWizardStorageInput(form: WizardFormState): StorageInput {
  const preset = getStoragePreset(form.presetId)
  const endpoint = resolveWizardEndpoint(form)
  const prefix = resolveWizardPrefix(form)
  const bucket = form.bucket.trim() || preset.defaultBucket

  let credentials: StorageCredentialsInput
  if (preset.kind === 's3') {
    credentials = {
      accessKeyId: form.accessKeyId.trim(),
      secretAccessKey: form.secretAccessKey.trim(),
    }
  } else if (preset.kind === 'zpan') {
    credentials = {
      authorization: form.zpanAuthorization,
    }
  } else if (preset.kind === 'aliyundrive') {
    credentials = {
      authorization: form.aliyunDriveAuthorization,
    }
  } else if (isSessionDrive(preset.kind)) {
    credentials = driveCredentials(preset.kind, form)
  } else if (preset.kind === 'google_drive') {
    credentials = {
      clientId: form.clientId.trim(),
      clientSecret: form.clientSecret.trim(),
      refreshToken: form.refreshToken.trim(),
    }
  } else {
    credentials = {
      clientId: form.clientId.trim(),
      refreshToken: form.refreshToken.trim(),
      ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
      ...(form.tenantId.trim() ? { tenantId: form.tenantId.trim() } : {}),
    }
  }

  const capacity = preset.kind === 's3' ? parseCapacityInput(form.capacityLimit, form.capacityUnit) : null
  const directories = buildStorageDirectoriesCreate(form.directories)

  return {
    name: form.name.trim() || preset.defaultName,
    kind: preset.kind,
    ...(endpoint ? { endpoint } : {}),
    ...(bucket ? { bucket } : {}),
    ...(preset.kind === 's3' ? { region: form.region.trim() || 'auto' } : {}),
    prefix,
    ...(preset.kind === 'google_drive' && bucket !== 'root' && form.folderPath.trim()
      ? { folderPath: form.folderPath.trim() }
      : {}),
    ...(directories ? { directories } : {}),
    ...(preset.kind === 's3' && capacity?.valid && capacity.bytes !== null ? { capacityBytes: capacity.bytes } : {}),
    ...(preset.kind === 's3' ? { forcePathStyle: form.forcePathStyle } : {}),
    isDefault: form.isDefault,
    isEnabled: true,
    credentials,
  }
}

export interface ParsedRcloneConfig {
  sectionName: string
  form: WizardFormState
}

export function parseRcloneConfig(raw: string, isDefault: boolean): ParsedRcloneConfig | null {
  const lines = raw.split(/\r?\n/u)
  let sectionName = ''
  const entries: Record<string, string> = {}

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line)
    if (sectionMatch) {
      if (sectionName && Object.keys(entries).length > 0) break
      sectionName = sectionMatch[1]!.trim()
      continue
    }
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim().toLowerCase()
    const value = line.slice(eqIndex + 1).trim()
    if (key && value) entries[key] = value
  }

  const type = (entries.type ?? '').toLowerCase()
  if (!type) return null

  if (type === 's3') {
    const provider = (entries.provider ?? '').toLowerCase()
    const endpoint = entries.endpoint ?? ''
    const r2Match = /^https?:\/\/([^.]+)\.r2\.cloudflarestorage\.com/iu.exec(endpoint)
    let presetId: StoragePresetId = 's3_other'
    if (provider === 'cloudflare' || r2Match) presetId = 's3_r2'
    else if (provider === 'backblaze' || /backblazeb2\.com/iu.test(endpoint)) presetId = 's3_b2'
    else if (provider === 'alibaba' || /aliyuncs\.com/iu.test(endpoint)) presetId = 's3_oss'
    else if (provider === 'tencentcos' || /myqcloud\.com/iu.test(endpoint)) presetId = 's3_cos'
    else if (provider === 'minio') presetId = 's3_minio'
    else if (provider === 'aws') presetId = 's3_aws'

    const form = createWizardForm(presetId, isDefault)
    form.name = sectionName || form.name
    form.accessKeyId = entries.access_key_id ?? ''
    form.secretAccessKey = entries.secret_access_key ?? ''
    if (entries.region) form.region = entries.region
    if (entries.bucket) form.bucket = entries.bucket
    if (r2Match) {
      form.r2AccountId = r2Match[1]!
      form.endpoint = endpoint
    } else if (endpoint) {
      form.endpoint = endpoint.startsWith('http') ? endpoint : `https://${endpoint}`
      form.endpointOverridden = isRegionDrivenPreset(presetId) || presetId === 's3_r2'
      if (presetId === 's3_b2' && !entries.region) {
        const b2Region = extractB2Region(form.endpoint)
        if (b2Region) form.region = b2Region
      }
    }
    if (entries.force_path_style) {
      form.forcePathStyle = entries.force_path_style.toLowerCase() === 'true'
    }
    return { sectionName: sectionName || form.name, form }
  }

  if (type === 'drive') {
    const form = createWizardForm('google_drive', isDefault)
    form.name = sectionName || form.name
    form.clientId = entries.client_id ?? ''
    form.clientSecret = entries.client_secret ?? ''
    form.refreshToken = extractRefreshToken(entries.token)
    if (entries.root_folder_id) {
      form.bucket = entries.root_folder_id
      form.locationMode = 'custom'
    }
    return { sectionName: sectionName || form.name, form }
  }

  if (type === 'onedrive') {
    const form = createWizardForm('onedrive', isDefault)
    form.name = sectionName || form.name
    form.clientId = entries.client_id ?? ''
    form.clientSecret = entries.client_secret ?? ''
    form.refreshToken = extractRefreshToken(entries.token)
    if (entries.drive_id) form.bucket = `drives/${entries.drive_id}`
    return { sectionName: sectionName || form.name, form }
  }

  return null
}

function extractRefreshToken(tokenField: string | undefined): string {
  if (!tokenField) return ''
  try {
    const parsed = JSON.parse(tokenField) as { refresh_token?: unknown }
    return typeof parsed.refresh_token === 'string' ? parsed.refresh_token : ''
  } catch {
    return ''
  }
}
