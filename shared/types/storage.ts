import type { HealthStatus } from './common'

export const DRIVE_REAUTHORIZATION_MESSAGE = 'The drive needs to be authorized again.'
export const DEVICE_DRIVES = ['115', 'baidu', 'guangya', 'mobile', 'quark'] as const
export type DeviceDriveKind = (typeof DEVICE_DRIVES)[number]
export function isDeviceDrive(kind: string): kind is DeviceDriveKind {
  return DEVICE_DRIVES.some((provider) => provider === kind)
}

export const SESSION_DRIVE_KINDS = [
  'quark',
  'uc',
  '115',
  'baidu',
  '123pan',
  'tianyi',
  'mobile',
  'pikpak',
  'guangya',
] as const
export type SessionDriveKind = (typeof SESSION_DRIVE_KINDS)[number]
export const DRIVE_ORIGINS: Record<SessionDriveKind, string> = {
  quark: 'https://pan.quark.cn',
  uc: 'https://drive.uc.cn',
  '115': 'https://115.com',
  baidu: 'https://pan.baidu.com',
  '123pan': 'https://www.123pan.com',
  tianyi: 'https://cloud.189.cn',
  mobile: 'https://yun.139.com',
  pikpak: 'https://mypikpak.com',
  guangya: 'https://www.guangyapan.com',
}
export const COOKIE_CLOUD_DRIVE_KINDS = [
  'quark',
  'uc',
  'tianyi',
  '115',
  'baidu',
  '123pan',
  'mobile',
  'aliyundrive',
] as const
export type CookieCloudDriveKind = (typeof COOKIE_CLOUD_DRIVE_KINDS)[number]
export function isCookieCloudDrive(kind: string): kind is CookieCloudDriveKind {
  return COOKIE_CLOUD_DRIVE_KINDS.some((drive) => drive === kind)
}
export const COOKIE_CLOUD_PRIMARY_DRIVES = ['quark', 'uc', 'tianyi', '123pan', 'mobile'] as const
export type CookieCloudPrimaryDriveKind = (typeof COOKIE_CLOUD_PRIMARY_DRIVES)[number]
export function isCookieCloudPrimaryDrive(kind: string): kind is CookieCloudPrimaryDriveKind {
  return COOKIE_CLOUD_PRIMARY_DRIVES.some((drive) => drive === kind)
}
export const SHARE_DRIVE_KINDS = ['aliyundrive', ...SESSION_DRIVE_KINDS] as const
export type ShareDriveKind = (typeof SHARE_DRIVE_KINDS)[number]
export const FOLDER_STORAGE_KINDS = ['zpan', 'google_drive', 'onedrive', ...SHARE_DRIVE_KINDS] as const
export const STORAGE_KINDS = ['s3', ...FOLDER_STORAGE_KINDS] as const
export function isSessionDrive(kind: string): kind is SessionDriveKind {
  return SESSION_DRIVE_KINDS.some((drive) => drive === kind)
}
export type StorageKind = (typeof STORAGE_KINDS)[number]

export const RELAY_REGIONS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc'] as const
export type RelayRegion = (typeof RELAY_REGIONS)[number]
export const PLAYBACK_ROUTES = ['direct', 'airtrove', ...RELAY_REGIONS] as const
export type PlaybackRoute = (typeof PLAYBACK_ROUTES)[number]
export const DEFAULT_PLAYBACK_ROUTE = 'airtrove' satisfies PlaybackRoute

export const UPLOAD_ROUTES = ['direct', 'airtrove', ...RELAY_REGIONS] as const
export type UploadRoute = (typeof UPLOAD_ROUTES)[number]

export function uploadRoutesOf(kind: StorageKind): readonly UploadRoute[] {
  return kind === 'aliyundrive' || kind === 'quark' || kind === 'uc' ? UPLOAD_ROUTES : []
}

const ALWAYS_DIRECT_KINDS: readonly StorageKind[] = ['s3', 'zpan', 'onedrive']
const BARE_LINK_KINDS: readonly StorageKind[] = ['aliyundrive', '123pan', 'mobile', 'pikpak', 'guangya']

export function playbackRoutesOf(kind: StorageKind): readonly PlaybackRoute[] {
  if (ALWAYS_DIRECT_KINDS.includes(kind)) return []
  return BARE_LINK_KINDS.includes(kind) ? PLAYBACK_ROUTES : PLAYBACK_ROUTES.filter((route) => route !== 'direct')
}

export const STORAGE_DIRECTORY_KEYS = ['movie', 'tv', 'music', 'ebook', 'audiobook'] as const
export type StorageDirectoryKey = (typeof STORAGE_DIRECTORY_KEYS)[number]

export type StorageDirectories = Partial<Record<StorageDirectoryKey, string>>
export type ResolvedStorageDirectories = Record<StorageDirectoryKey, string>
export type StorageDirectoriesInput = Partial<Record<StorageDirectoryKey, string | null>>

export type StorageRouting = Partial<Record<StorageDirectoryKey, string>>
export type StorageRoutingInput = Partial<Record<StorageDirectoryKey, string | null>>

export interface StorageChoice {
  id: string
  name: string
  kind: StorageKind
  isDefault: boolean
  isEnabled: boolean
  healthStatus: HealthStatus
}

export interface StorageSummary extends StorageChoice {
  endpoint: string
  bucket: string
  region: string
  prefix: string | null
  folderPath?: string | null
  directories: StorageDirectories
  capacityBytes: number | null
  forcePathStyle: boolean
  credentialsConfigured: boolean
  cookieCloud?: boolean
  playbackRoute: PlaybackRoute | null
  uploadRoute?: UploadRoute | null
  healthMessage: string | null
  healthCheckedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface StorageCredentialsInput {
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  personalAccessToken?: string
  authorization?: string
  cookieCloud?: boolean
  clientId?: string
  clientSecret?: string
  refreshToken?: string
  tenantId?: string
  tokenEndpoint?: string
  relay?: string
}

export interface CookieCloudSummary {
  configured: boolean
  endpoint: string | null
  uuid: string | null
  syncedAt: number | null
  drives: CookieCloudDriveKind[]
}

export interface CookieCloudInput {
  endpoint?: string
  uuid?: string
  password?: string
}

export interface StorageInput {
  name: string
  kind: StorageKind
  endpoint?: string
  bucket?: string
  region?: string
  prefix?: string | null
  folderPath?: string | null
  directories?: StorageDirectoriesInput | null
  capacityBytes?: number | null
  forcePathStyle?: boolean
  isDefault?: boolean
  isEnabled?: boolean
  credentials: StorageCredentialsInput
}

export interface StoragePatch {
  name?: string
  endpoint?: string
  bucket?: string
  region?: string
  prefix?: string | null
  folderPath?: string | null
  directories?: StorageDirectoriesInput | null
  capacityBytes?: number | null
  forcePathStyle?: boolean
  isDefault?: boolean
  isEnabled?: boolean
  playbackRoute?: PlaybackRoute
  uploadRoute?: UploadRoute
  credentials?: Partial<StorageCredentialsInput> | null
}

export interface StorageHealth {
  status: HealthStatus
  message: string | null
  checkedAt: number | null
}

export interface DownloadUploadPartGrant {
  partNumber: number
  url: string
  method: 'PUT' | 'POST'
  responseCheck?: 'xml-result-code'
  expiresAt: number
  headers?: Record<string, string>
  offset?: number
  length?: number
}

export interface StorageScanFileMedia {
  width: number | null
  height: number | null
  durationSeconds: number | null
  videoCodec: string | null
  audioCodec: string | null
  audioChannels: number | null
}
