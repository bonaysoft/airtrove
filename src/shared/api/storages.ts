import type {
  CookieCloudInput,
  CookieCloudSummary,
  DeviceDriveKind,
  StorageChoice,
  StorageCredentialsInput,
  StorageHealth,
  StorageInput,
  StorageKind,
  StoragePatch,
  StorageRouting,
  StorageRoutingInput,
  StorageSummary,
  UploadRoute,
} from '@shared/types/storage'
import { ApiError, type ApiPage, apiRequest, jsonBody, mergePatch } from './client'

export interface StorageWithEtag {
  item: StorageSummary
  etag: string | null
}

export async function listStorages() {
  return apiRequest<ApiPage<StorageSummary>>('/api/storages?page=1&pageSize=50', 'Failed to load storages.')
}

export async function listStorageChoices() {
  return apiRequest<ApiPage<StorageChoice>>('/api/storages?page=1&pageSize=50', 'Failed to load storages.')
}

export async function createStorage(input: StorageInput): Promise<StorageWithEtag> {
  return requestWithEtag<StorageSummary>('/api/storages', 'Failed to create storage.', jsonBody(input))
}

export async function getStorage(storageId: string): Promise<StorageWithEtag> {
  return requestWithEtag<StorageSummary>(`/api/storages/${storageId}`, 'Failed to load storage.')
}

export async function updateStorage(storageId: string, etag: string, input: StoragePatch): Promise<StorageWithEtag> {
  const init = mergePatch(input)
  return requestWithEtag<StorageSummary>(`/api/storages/${storageId}`, 'Failed to update storage.', {
    ...init,
    headers: {
      ...init.headers,
      'If-Match': etag,
    },
  })
}

export async function testUploadLine(storageId: string, downloaderId: string, route: UploadRoute, signal: AbortSignal) {
  return apiRequest<{ elapsedMs: number; sizeBytes: number; colo: string | null }>(
    `/api/storages/${storageId}/upload-tests`,
    'Could not test upload line.',
    { ...jsonBody({ downloaderId, route }), signal },
  )
}

export async function deleteStorage(storageId: string, etag?: string) {
  return apiRequest<void>(`/api/storages/${storageId}`, 'Failed to delete storage.', {
    method: 'DELETE',
    headers: etag ? { 'If-Match': etag } : undefined,
  })
}

export async function checkStorageHealth(storageId: string) {
  return apiRequest<StorageHealth>(`/api/storages/${storageId}/health`, 'Failed to check storage health.', {
    method: 'GET',
    cache: 'no-store',
  })
}

export async function startGoogleDriveAuthorization(input: { clientId: string; clientSecret: string }) {
  return apiRequest<{ authorizationUrl: string }>(
    '/api/google-drive-authorizations',
    'Failed to start the Google authorization.',
    jsonBody(input),
  )
}

export async function startOneDriveAuthorization(input: {
  clientId: string
  clientSecret?: string
  tenantId?: string
}) {
  return apiRequest<{ authorizationUrl: string }>(
    '/api/onedrive-authorizations',
    'Failed to start the Microsoft authorization.',
    jsonBody(input),
  )
}

export async function startAliyunDriveAuthorization(input: { clientId: string; clientSecret: string }) {
  return apiRequest<{ authorizationUrl: string }>(
    '/api/aliyundrive-authorizations',
    'Failed to start the Aliyun Drive authorization.',
    jsonBody(input),
  )
}

export interface AliyunDriveScan {
  qrCodeUrl: string
  scan: string
  expiresAt: number
}

export type AliyunDriveScanCheck =
  | { status: 'waiting' | 'scanned' }
  | { status: 'authorized'; authorization: string; account: string | null }

export async function startAliyunDriveScan(input: { relay: string }) {
  return apiRequest<AliyunDriveScan>(
    '/api/aliyundrive-scans',
    'Failed to show a code to scan with Aliyun Drive.',
    jsonBody(input),
  )
}

export async function checkAliyunDriveScan(input: { scan: string }) {
  return apiRequest<AliyunDriveScanCheck>(
    '/api/aliyundrive-scan-checks',
    'Failed to check the Aliyun Drive scan.',
    jsonBody(input),
  )
}

export interface StorageFolderListing {
  items: { name: string; locator: string }[]
  authorization?: string
}

export interface StorageTest {
  status: 'online'
  message: string
}

export async function testStorage(input: {
  kind: StorageKind
  endpoint?: string
  bucket?: string
  credentials: StorageCredentialsInput
}) {
  return apiRequest<StorageTest>('/api/storage-tests', 'The connection test failed.', jsonBody(input))
}

export async function listStorageFolders(input: {
  storageId?: string
  kind: Exclude<StorageKind, 's3'>
  endpoint?: string
  bucket?: string
  parent: string
  credentials?: StorageCredentialsInput
}) {
  return apiRequest<StorageFolderListing>(
    '/api/storage-folder-listings',
    'Failed to list the folders.',
    jsonBody(input),
  )
}

export async function getCookieCloud() {
  return apiRequest<CookieCloudSummary>('/api/cookie-cloud', 'Failed to load CookieCloud status.', {
    method: 'GET',
    cache: 'no-store',
  })
}

export async function syncCookieCloud(input: CookieCloudInput) {
  return apiRequest<CookieCloudSummary>('/api/cookie-cloud', 'Failed to sync CookieCloud.', {
    ...jsonBody(input),
    method: 'PUT',
  })
}

export async function deleteCookieCloud() {
  return apiRequest<void>('/api/cookie-cloud', 'Failed to disconnect CookieCloud.', {
    method: 'DELETE',
  })
}

export async function getStorageRouting() {
  const response = await apiRequest<{ routing: StorageRouting }>(
    '/api/storage-routing',
    'Failed to load storage routing rules.',
    { method: 'GET', cache: 'no-store' },
  )
  return response.routing
}

export async function updateStorageRouting(routing: StorageRoutingInput) {
  const response = await apiRequest<{ routing: StorageRouting }>(
    '/api/storage-routing',
    'Failed to update storage routing rules.',
    { ...jsonBody({ routing }), method: 'PUT' },
  )
  return response.routing
}

async function requestWithEtag<T>(
  path: string,
  fallbackMessage: string,
  init?: RequestInit,
): Promise<{ item: T; etag: string | null }> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  if (!response.ok) {
    const payload = (await response
      .clone()
      .json()
      .catch(() => null)) as { detail?: string } | null
    throw new ApiError(payload?.detail || fallbackMessage, response.status, payload ?? undefined)
  }
  const item = (await response.json()) as T
  return { item, etag: response.headers.get('ETag') }
}

export interface DriveSignIn {
  scan: string
  qrText?: string
  userCode?: string
  verificationUrl?: string
  interval: number
  expiresAt: number
}

export function startDriveSignIn(input: {
  kind: DeviceDriveKind
  appKey?: string
  clientId: string
  clientSecret?: string
}) {
  return apiRequest<DriveSignIn>('/api/drive-authorizations', 'Could not start drive authorization.', jsonBody(input))
}

export function checkDriveSignIn(
  scan:
    | string
    | {
        kind: 'quark'
        source: 'openlist'
        clientId: string
        clientSecret: string
        accessToken: string
        refreshToken: string
      }
    | {
        kind: 'baidu'
        source: 'openlist'
        relay: string
        accessToken: string
        refreshToken: string
      },
) {
  return apiRequest<{ status: 'waiting' | 'scanned' } | { status: 'authorized'; authorization: string }>(
    '/api/drive-authorization-checks',
    'Could not check drive authorization.',
    jsonBody(typeof scan === 'string' ? { scan } : scan),
  )
}
