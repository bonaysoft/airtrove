import type { HealthStatus } from './common'

export const STORAGE_KINDS = ['s3', 'zpan', 'google_drive', 'onedrive', 'aliyundrive'] as const
export type StorageKind = (typeof STORAGE_KINDS)[number]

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
  healthMessage: string | null
  healthCheckedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface StorageCredentialsInput {
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  authorization?: string
  clientId?: string
  clientSecret?: string
  refreshToken?: string
  tenantId?: string
  tokenEndpoint?: string
  relay?: string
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
  method: 'PUT'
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
