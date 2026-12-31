import { createHash } from 'node:crypto'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import {
  ResourceConflictError,
  ResourceNotFoundError,
  ResourceUnavailableError,
  StaleWriteError,
} from '@server/kernel/errors'
import {
  assertWithinLimit,
  ConnectorCredentialsUnreadableError,
  decryptConnectorPayload,
  encryptConnectorPayload,
} from '@server/modules/platform'
import {
  DEFAULT_STORAGE_DIRECTORIES,
  hasConflictingAudioDirectories,
  normalizeStorageDirectory,
} from '@shared/download-metadata'
import {
  DEFAULT_PLAYBACK_ROUTE,
  DRIVE_ORIGINS,
  DRIVE_REAUTHORIZATION_MESSAGE,
  isCookieCloudDrive,
  isCookieCloudPrimaryDrive,
  isDeviceDrive,
  isSessionDrive,
  type PlaybackRoute,
  playbackRoutesOf,
  STORAGE_DIRECTORY_KEYS,
  type StorageChoice,
  type StorageCredentialsInput,
  type StorageDirectories,
  type StorageDirectoriesInput,
  type StorageHealth,
  type StorageInput,
  type StorageKind,
  type StoragePatch,
  type StorageRouting,
  type StorageRoutingInput,
  type StorageSummary,
  uploadRoutesOf,
} from '@shared/types/storage'
import type { StorageConfig, StorageDeps, StorageFolder, StorageRecord, StorageSession } from '../ports'
import {
  AliyunDriveAuthorizationError,
  createAliyunDriveSession,
  openAliyunDriveDraftSession,
  redeemAliyunDriveGrant,
} from './aliyundrive-authorization'
import { resolveCookieCloudCredential } from './cookie-cloud'
import { deviceCredentials, driveApproval, driveSession } from './drive-authorization'
import { isFresh } from './rotating-session'
import {
  createZpanSession,
  openZpanDraftSession,
  redeemZpanGrant,
  ZpanAuthorizationError,
  type ZpanDraftSession,
} from './zpan-authorization'

const DEFAULT_ENDPOINTS: Partial<Record<StorageKind, string>> = {
  google_drive: 'https://www.googleapis.com',
  onedrive: 'https://graph.microsoft.com',
  aliyundrive: 'https://openapi.alipan.com',
}

function storageEndpoint(kind: StorageKind, endpoint?: string) {
  if (isSessionDrive(kind)) return DRIVE_ORIGINS[kind]
  return (endpoint?.trim() || DEFAULT_ENDPOINTS[kind] || '').replace(/\/+$/u, '')
}

const DEFAULT_BUCKETS: Partial<Record<StorageKind, string>> = {
  zpan: 'default',
  google_drive: 'root',
  onedrive: 'me/drive',
  aliyundrive: 'resource',
}

export class StorageValidationError extends Error {
  readonly field: string
  constructor(field: string, message: string) {
    super(message)
    this.name = 'StorageValidationError'
    this.field = field
  }
}

export function storageEtag(record: Pick<StorageRecord, 'id' | 'updatedAt'>): string {
  return `"storage-${record.id}-${record.updatedAt}"`
}

export function parseStorageEtag(headerValue: string, id: string): number | null {
  const trimmed = headerValue.trim()
  const prefix = `"storage-${id}-`
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith('"')) return null
  const rawTimestamp = trimmed.slice(prefix.length, -1)
  if (!/^\d+$/u.test(rawTimestamp)) return null
  const parsed = Number(rawTimestamp)
  return Number.isSafeInteger(parsed) ? parsed : null
}

export async function listStorages(
  deps: StorageDeps,
  input: { page: number; pageSize: number },
): Promise<{ items: StorageSummary[]; total: number }> {
  const repo = requireStoragesRepo(deps)
  const result = await repo.list(input)
  return {
    items: result.items.map(toSummary),
    total: result.total,
  }
}

export async function listStorageChoices(deps: StorageDeps): Promise<StorageChoice[]> {
  const records = await requireStoragesRepo(deps).listEnabled()
  return records.map(toChoice)
}

export async function getStorage(deps: StorageDeps, storageId: string): Promise<StorageSummary | null> {
  const repo = requireStoragesRepo(deps)
  const record = await repo.get(storageId)
  return record ? toSummary(record) : null
}

export async function getStorageChoice(deps: StorageDeps, storageId: string): Promise<StorageChoice | null> {
  const record = await requireStoragesRepo(deps).getEnabled(storageId)
  return record ? toChoice(record) : null
}

export async function countedStorages(deps: Pick<StorageDeps, 'storagesRepo'>): Promise<string[]> {
  if (!deps.storagesRepo) return []
  const { items } = await deps.storagesRepo.list({ page: 1, pageSize: 100 })
  return items.map((item) => item.name)
}

export async function listStorageFolders(
  deps: StorageDeps,
  credentialsSecret: string,
  input: {
    storageId?: string
    kind: StorageKind
    endpoint?: string
    bucket?: string
    parent: string
    credentials?: StorageCredentialsInput
  },
): Promise<{ items: StorageFolder[]; authorization: string | null }> {
  const gateway = deps.storageGateways?.[input.kind]
  if (!gateway?.listFolders) throw new ResourceUnavailableError('This storage cannot list its folders.')
  const hasNewCredentials = Boolean(input.credentials && Object.keys(input.credentials).length > 0)

  if (input.storageId && !hasNewCredentials) {
    const record = await requireStoragesRepo(deps).get(input.storageId)
    if (!record || record.kind !== input.kind) throw new ResourceNotFoundError('Storage not found.')
    const endpoint = storageEndpoint(input.kind, record.endpoint)
    if (input.endpoint && storageEndpoint(input.kind, input.endpoint) !== endpoint) {
      throw new Error('This storage moved to another address. Authorize it again to browse its folders.')
    }
    const config = await toStorageConfig(deps, credentialsSecret, record)
    const bucket = (input.bucket?.trim() || config.bucket).replace(/^\/+|\/+$/gu, '')
    const items = await gateway.listFolders({ ...config, endpoint, bucket }, { parent: input.parent })
    return { items, authorization: null }
  }

  const draft = await buildDraftStorageConfig(deps, credentialsSecret, input)
  const items = await gateway.listFolders(draft.config, { parent: input.parent })
  return { items, authorization: draft.zpanDraft ? await draft.zpanDraft.authorization() : null }
}

export async function testStorageConnection(
  deps: StorageDeps,
  credentialsSecret: string,
  input: {
    kind: StorageKind
    endpoint?: string
    bucket?: string
    credentials?: StorageCredentialsInput
  },
): Promise<{ status: 'online'; message: string }> {
  const gateway = deps.storageGateways?.[input.kind]
  if (!gateway?.probe) throw new ResourceUnavailableError('This storage cannot be tested.')
  const draft = await buildDraftStorageConfig(deps, credentialsSecret, input)
  try {
    await gateway.probe(draft.config)
  } catch (error) {
    throw storageProbeFailure(input.kind, error)
  }
  return { status: 'online', message: 'Connection check succeeded.' }
}

async function buildDraftStorageConfig(
  deps: StorageDeps,
  credentialsSecret: string,
  input: {
    kind: StorageKind
    endpoint?: string
    bucket?: string
    credentials?: StorageCredentialsInput
  },
): Promise<{ config: StorageConfig; zpanDraft: ZpanDraftSession | null }> {
  const rawCredentials = input.credentials ?? {}
  const endpoint = storageEndpoint(input.kind, input.endpoint)

  let credentials: StorageConfig['credentials']
  let session: StorageSession | undefined
  let zpanDraft: ZpanDraftSession | null = null
  if (input.kind === 'zpan') {
    const draft = await openZpanDraftSession(
      deps,
      credentialsSecret,
      requireZpanAuthorization(rawCredentials),
      endpoint,
    )
    zpanDraft = draft
    credentials = draft.credentials
    session = draft.session
  } else if (input.kind === 'aliyundrive') {
    const draft = await openAliyunDriveDraftSession(credentialsSecret, requireAliyunDriveAuthorization(rawCredentials))
    credentials = draft.credentials
    session = draft.session
  } else if (isCookieCloudPrimaryDrive(input.kind) && rawCredentials.cookieCloud) {
    const cookieSession = await resolveCookieCloudCredential(deps, input.kind)
    if (!cookieSession) {
      throw new StorageValidationError('credentials', 'Sync CookieCloud with this drive signed in first.')
    }
    credentials = { driveSession: cookieSession, shareSession: cookieSession, authMode: 'web' }
  } else if (deps.storageGateways?.[input.kind]?.authorizeApplication) {
    credentials = deviceCredentials(
      (await applicationCredentials(deps, input.kind, rawCredentials)).applicationToken.accessToken,
    )
  } else if (isDeviceDrive(input.kind)) {
    credentials = (await driveApproval(credentialsSecret, input.kind, rawCredentials)).draft
  } else {
    credentials = normalizeCredentials(input.kind, rawCredentials)
  }

  return {
    config: {
      kind: input.kind,
      endpoint,
      bucket: (input.bucket?.trim() || DEFAULT_BUCKETS[input.kind] || '').replace(/^\/+|\/+$/gu, ''),
      region: 'auto',
      prefix: null,
      credentials,
      options: { forcePathStyle: true },
      ...(session ? { session } : {}),
    },
    zpanDraft,
  }
}

function storageProbeFailure(kind: StorageKind, error: unknown): Error {
  const message = error instanceof Error ? error.message : 'The storage did not answer.'
  const status =
    typeof error === 'object' && error !== null && 'status' in error ? (error as { status: unknown }).status : null
  if (typeof status !== 'number') return error instanceof Error ? error : new Error(message)
  if (kind === 's3') {
    if (status === 403) return new Error('Access denied: the access key, secret, or endpoint was refused.')
    if (status === 404) return new Error('The bucket was not found at that endpoint.')
  } else {
    if (status === 401 || status === 403) return new Error('The credentials were refused.')
    if (status === 404) return new Error('The folder or drive was not found.')
  }
  if (kind === 's3') return new Error(`The storage did not answer (HTTP ${status}).`)
  return error instanceof Error ? error : new Error(message)
}

export async function getStorageRouting(deps: StorageDeps): Promise<StorageRouting> {
  if (!deps.siteSettings) return {}
  return (await deps.siteSettings.get('storage_routing')) ?? {}
}

export async function updateStorageRouting(
  deps: StorageDeps,
  input: StorageRoutingInput,
  now = Date.now(),
): Promise<StorageRouting> {
  if (!deps.siteSettings) throw new ResourceUnavailableError('Site settings are not configured.')
  const repo = requireStoragesRepo(deps)
  const next: StorageRouting = {}
  for (const key of STORAGE_DIRECTORY_KEYS) {
    const raw = input[key]
    if (!raw) continue
    const storageId = raw.trim()
    if (!storageId) continue
    const target = await repo.getEnabled(storageId)
    if (!target) {
      throw new StorageValidationError(`routing.${key}`, 'The selected storage is not available.')
    }
    next[key] = target.id
  }
  if (Object.keys(next).length === 0) {
    await deps.siteSettings.delete(['storage_routing'], now)
    return {}
  }
  await deps.siteSettings.set('storage_routing', next, now)
  return next
}

async function assertCookieCloudDriveAvailable(
  repo: ReturnType<typeof requireStoragesRepo>,
  credentialsSecret: string,
  kind: StorageKind,
  excludeStorageId?: string,
): Promise<void> {
  const page = await repo.list({ page: 1, pageSize: 100 })
  for (const existing of page.items) {
    if (existing.kind !== kind || existing.id === excludeStorageId) continue
    if (existing.options.cookieCloud) {
      throw new ResourceConflictError('This drive is already connected via CookieCloud.')
    }
    const stored = await decryptStorageCredentials(credentialsSecret, existing.credentialsEncrypted, existing.kind)
    if (stored.cookieCloud) {
      throw new ResourceConflictError('This drive is already connected via CookieCloud.')
    }
  }
}

export async function createStorage(
  deps: StorageDeps,
  credentialsSecret: string,
  input: StorageInput,
): Promise<StorageSummary> {
  const repo = requireStoragesRepo(deps)
  await assertWithinLimit(deps, 'storages', async () => (await countedStorages(deps)).length)
  const now = Date.now()
  const endpoint = storageEndpoint(input.kind, input.endpoint)
  const usingCookieCloud = Boolean(isCookieCloudPrimaryDrive(input.kind) && input.credentials.cookieCloud)
  let credentials: StorageCredentialsInput | StoredCredentials
  if (input.kind === 'zpan') {
    credentials = await redeemZpanGrant(credentialsSecret, requireZpanAuthorization(input.credentials), endpoint)
  } else if (input.kind === 'aliyundrive') {
    credentials = await redeemAliyunDriveGrant(credentialsSecret, requireAliyunDriveAuthorization(input.credentials))
  } else if (usingCookieCloud && isCookieCloudPrimaryDrive(input.kind)) {
    await assertCookieCloudDriveAvailable(repo, credentialsSecret, input.kind)
    const cookieSession = await resolveCookieCloudCredential(deps, input.kind)
    if (!cookieSession) {
      throw new StorageValidationError('credentials', 'Sync CookieCloud with this drive signed in first.')
    }
    credentials = { cookieCloud: true }
  } else if (isDeviceDrive(input.kind)) {
    credentials = (await driveApproval(credentialsSecret, input.kind, input.credentials)).credentials
  } else if (deps.storageGateways?.[input.kind]?.authorizeApplication) {
    credentials = await applicationCredentials(deps, input.kind, input.credentials)
  } else {
    credentials = input.credentials
  }
  const credentialsEncrypted = await encryptConnectorPayload(
    credentialsSecret,
    normalizeCredentials(input.kind, credentials),
  )
  const bucket = input.bucket?.trim() || DEFAULT_BUCKETS[input.kind] || ''
  const capacityBytes = normalizeCapacityBytes(input.kind, input.capacityBytes)
  const directories = normalizeDirectories(input.directories)
  const folderPath =
    input.kind === 'google_drive' && bucket !== 'root' ? normalizeFolderPath(input.folderPath) : undefined
  const record = await repo.create({
    id: generateUuidV7(now),
    name: input.name.trim(),
    kind: input.kind,
    endpoint,
    bucket,
    region: input.region?.trim() || 'auto',
    prefix: normalizePrefix(input.prefix),
    capacityBytes,
    credentialsEncrypted,
    options: {
      forcePathStyle: input.forcePathStyle !== false,
      ...(directories ? { directories } : {}),
      ...(folderPath ? { folderPath } : {}),
      ...(usingCookieCloud ? { cookieCloud: true } : {}),
    },
    isDefault: input.isDefault ?? false,
    isEnabled: input.isEnabled ?? true,
    createdAt: now,
    updatedAt: now,
  })
  return toSummary(record)
}

export async function updateStorage(
  deps: StorageDeps,
  credentialsSecret: string,
  storageId: string,
  expectedUpdatedAt: number,
  patch: StoragePatch,
): Promise<StorageSummary | null> {
  const repo = requireStoragesRepo(deps)
  const current = await repo.get(storageId)
  if (!current) return null
  if (current.updatedAt !== expectedUpdatedAt) throw new StaleWriteError()

  const endpoint = patch.endpoint === undefined ? current.endpoint : storageEndpoint(current.kind, patch.endpoint)
  let credentialsEncrypted: string | undefined
  let nextCookieCloud = current.options.cookieCloud
  if (current.kind === 'zpan') {
    const authorization = patch.credentials?.authorization?.trim()
    if (authorization) {
      const credentials = await redeemZpanGrant(credentialsSecret, authorization, endpoint)
      credentialsEncrypted = await encryptConnectorPayload(credentialsSecret, normalizeCredentials('zpan', credentials))
    } else if (endpoint !== current.endpoint) {
      throw new ZpanAuthorizationError('A ZPan storage moved to another address has to be authorized again.')
    }
  } else if (current.kind === 'aliyundrive') {
    const { authorization: grant } = patch.credentials ?? {}
    const authorization = grant?.trim()
    if (authorization) {
      const credentials = await redeemAliyunDriveGrant(credentialsSecret, authorization)
      credentialsEncrypted = await encryptConnectorPayload(
        credentialsSecret,
        normalizeCredentials(current.kind, credentials),
      )
    }
  } else if (isCookieCloudPrimaryDrive(current.kind) && patch.credentials?.cookieCloud) {
    await assertCookieCloudDriveAvailable(repo, credentialsSecret, current.kind, storageId)
    const cookieSession = await resolveCookieCloudCredential(deps, current.kind)
    if (!cookieSession) {
      throw new StorageValidationError('credentials', 'Sync CookieCloud with this drive signed in first.')
    }
    credentialsEncrypted = await encryptConnectorPayload(credentialsSecret, { cookieCloud: true })
    nextCookieCloud = true
  } else if (isDeviceDrive(current.kind) && patch.credentials) {
    const { credentials } = await driveApproval(credentialsSecret, current.kind, patch.credentials)
    credentialsEncrypted = await encryptConnectorPayload(credentialsSecret, credentials)
    nextCookieCloud = false
  } else if (deps.storageGateways?.[current.kind]?.authorizeApplication && patch.credentials) {
    const fresh = await applicationCredentials(deps, current.kind, patch.credentials)
    credentialsEncrypted = await encryptConnectorPayload(credentialsSecret, fresh)
    nextCookieCloud = false
  } else if (patch.credentials && Object.keys(patch.credentials).length > 0) {
    const existing = await readableCredentials(credentialsSecret, current.credentialsEncrypted, current.kind)
    const merged = mergeCredentials(current.kind, existing, patch.credentials)
    credentialsEncrypted = await encryptConnectorPayload(credentialsSecret, merged)
    nextCookieCloud = false
  }

  const capacityBytes =
    patch.capacityBytes !== undefined
      ? normalizeCapacityBytes(current.kind, patch.capacityBytes)
      : current.capacityBytes

  const directories =
    patch.directories !== undefined
      ? normalizeDirectories(patch.directories, current.options.directories)
      : current.options.directories

  const nextBucket = patch.bucket !== undefined ? patch.bucket.trim() : current.bucket
  const folderPath =
    current.kind === 'google_drive'
      ? nextBucket === 'root'
        ? undefined
        : patch.folderPath !== undefined
          ? normalizeFolderPath(patch.folderPath)
          : current.options.folderPath
      : undefined

  const uploadRoute = patch.uploadRoute ?? current.options.uploadRoute
  if (uploadRoute && !uploadRoutesOf(current.kind).includes(uploadRoute)) {
    throw new StorageValidationError('uploadRoute', 'This storage does not support choosing an upload line.')
  }

  const playbackRoute = patch.playbackRoute ?? current.options.playbackRoute
  if (playbackRoute) {
    const credentials = await readableCredentials(
      credentialsSecret,
      credentialsEncrypted ?? current.credentialsEncrypted,
      current.kind,
    )
    assertPlaybackRoute(current.kind, playbackRoute, Boolean(credentials.cookieCloud))
  }

  const updated = await repo.update(storageId, expectedUpdatedAt, {
    name: patch.name !== undefined ? patch.name.trim() : current.name,
    endpoint,
    bucket: nextBucket,
    region: patch.region !== undefined ? patch.region.trim() || 'auto' : current.region,
    prefix: patch.prefix !== undefined ? normalizePrefix(patch.prefix) : current.prefix,
    capacityBytes,
    credentialsEncrypted,
    options: {
      forcePathStyle: patch.forcePathStyle !== undefined ? patch.forcePathStyle : current.options.forcePathStyle,
      ...(directories ? { directories } : {}),
      ...(folderPath ? { folderPath } : {}),
      ...(nextCookieCloud ? { cookieCloud: true } : {}),
      ...(uploadRoute ? { uploadRoute } : {}),
      ...(playbackRoute ? { playbackRoute } : {}),
    },
    isDefault: patch.isDefault !== undefined ? patch.isDefault : current.isDefault,
    isEnabled: patch.isEnabled !== undefined ? patch.isEnabled : current.isEnabled,
  })
  if (!updated) throw new StaleWriteError()
  return toSummary(updated)
}

export async function deleteStorage(
  deps: StorageDeps,
  storageId: string,
  expectedUpdatedAt?: number,
): Promise<boolean> {
  const repo = requireStoragesRepo(deps)
  const current = await repo.get(storageId)
  if (!current) return false
  if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
    throw new StaleWriteError()
  }
  const deleted = await repo.softDelete(storageId, expectedUpdatedAt ?? current.updatedAt)
  if (!deleted && (await repo.get(storageId))) throw new StaleWriteError()
  return deleted
}

export async function checkStorageHealth(
  deps: StorageDeps,
  credentialsSecret: string,
  storageId: string,
): Promise<StorageHealth | null> {
  const repo = requireStoragesRepo(deps)
  const record = await repo.get(storageId)
  if (!record) return null

  const gateway = deps.storageGateways?.[record.kind]
  if (!gateway) throw new ResourceUnavailableError('Storage gateway is not configured.')

  const checkedAt = Date.now()
  let status: 'online' | 'offline' = 'online'
  let message = 'Connection check succeeded.'
  try {
    const config = await toStorageConfig(deps, credentialsSecret, record)
    try {
      await gateway.probe(config)
    } catch (probeError) {
      if (
        isCookieCloudPrimaryDrive(record.kind) &&
        config.credentials.authMode === 'web' &&
        probeError instanceof Error &&
        probeError.message === DRIVE_REAUTHORIZATION_MESSAGE
      ) {
        const refreshed = await resolveCookieCloudCredential(deps, record.kind, { refresh: true })
        if (!refreshed) throw probeError
        await gateway.probe({
          ...config,
          credentials: { driveSession: refreshed, shareSession: refreshed, authMode: 'web' },
        })
      } else {
        throw probeError
      }
    }
  } catch (error) {
    if (error instanceof StaleWriteError) return storageHealth(await repo.get(storageId))
    status = 'offline'
    message = error instanceof Error ? error.message : 'Connection check failed.'
  }

  return storageHealth(await repo.setHealth(storageId, { status, message, checkedAt }))
}

function storageHealth(updated: StorageRecord | null): StorageHealth | null {
  if (!updated) return null
  return {
    status: updated.healthStatus,
    message: updated.healthMessage,
    checkedAt: updated.healthCheckedAt,
  }
}

export async function resolveStorageConfig(
  deps: StorageDeps,
  credentialsSecret: string,
  storageId: string,
): Promise<{ record: StorageRecord; config: StorageConfig }> {
  const repo = requireStoragesRepo(deps)
  const record = await repo.getEnabled(storageId)
  if (!record) throw new ResourceNotFoundError('Storage not found.')
  return {
    record,
    config: await toStorageConfig(deps, credentialsSecret, record),
  }
}

export function storageConfigOf(
  deps: StorageDeps,
  credentialsSecret: string,
  record: StorageRecord,
): Promise<StorageConfig> {
  return toStorageConfig(deps, credentialsSecret, record)
}

type ApplicationToken = { accessToken: string; expiresAt: number }
export type StoredCredentials = StorageConfig['credentials'] & { applicationToken?: ApplicationToken }
const applications = new Map<string, { pending: Promise<ApplicationToken>; expiresAt?: number }>()
async function applicationCredentials(deps: StorageDeps, kind: StorageKind, input: StorageCredentialsInput) {
  const clientId = input.clientId?.trim()
  const clientSecret = input.clientSecret?.trim()
  const authorize = deps.storageGateways?.[kind]?.authorizeApplication
  if (!clientId || !clientSecret || !authorize)
    throw new StorageValidationError('credentials', 'Sign in to the drive first.')
  const key = createHash('sha256')
    .update(JSON.stringify([kind, clientId, clientSecret]))
    .digest('hex')
  const cached = applications.get(key)
  if (cached && (cached.expiresAt === undefined || isFresh(cached.expiresAt)))
    return { clientId, clientSecret, applicationToken: await cached.pending }
  if (applications.size >= 64) applications.delete(applications.keys().next().value!)
  const entry: { pending: Promise<ApplicationToken>; expiresAt?: number } = {
    pending: authorize(clientId, clientSecret),
  }
  applications.set(key, entry)
  try {
    const applicationToken = await entry.pending
    entry.expiresAt = applicationToken.expiresAt
    return { clientId, clientSecret, applicationToken }
  } catch (error) {
    if (applications.get(key) === entry) applications.delete(key)
    throw error
  }
}

async function toStorageConfig(
  deps: StorageDeps,
  credentialsSecret: string,
  record: StorageRecord,
): Promise<StorageConfig> {
  let credentials = await decryptStorageCredentials(credentialsSecret, record.credentialsEncrypted, record.kind)
  if (isCookieCloudPrimaryDrive(record.kind) && credentials.cookieCloud) {
    const cookieSession = await resolveCookieCloudCredential(deps, record.kind)
    if (!cookieSession) throw new ResourceConflictError(DRIVE_REAUTHORIZATION_MESSAGE)
    credentials = { driveSession: cookieSession, shareSession: cookieSession, authMode: 'web' }
  } else {
    if (deps.storageGateways?.[record.kind]?.authorizeApplication) {
      let token = credentials.applicationToken
      if (!token || !isFresh(token.expiresAt)) {
        const renewed = await applicationCredentials(deps, record.kind, credentials)
        const sealed = await encryptConnectorPayload(credentialsSecret, renewed)
        if (!(await requireStoragesRepo(deps).saveCredentials(record.id, sealed, record.credentialsEncrypted)))
          throw new StaleWriteError()
        token = renewed.applicationToken
      }
      credentials = deviceCredentials(token.accessToken)
    }
    if (isDeviceDrive(record.kind) && credentials.refreshToken) {
      const session = driveSession(deps, credentialsSecret, record.id, record.kind, record.credentialsEncrypted)
      credentials = deviceCredentials(await session.accessToken())
    }
    if (isCookieCloudDrive(record.kind)) {
      const shareSession = await resolveCookieCloudCredential(deps, record.kind)
      if (shareSession) credentials = { ...credentials, shareSession }
    }
  }
  return {
    kind: record.kind,
    endpoint: record.endpoint,
    bucket: record.bucket,
    region: record.region,
    prefix: record.prefix,
    credentials,
    options: record.options,
    ...(isSessionDrive(record.kind) || record.kind === 'aliyundrive'
      ? {
          uploadState: {
            storageId: record.id,
            seal: (value: unknown) => encryptConnectorPayload(credentialsSecret, value),
            open: (sealed: string) => decryptConnectorPayload(credentialsSecret, sealed),
          },
        }
      : {}),
    ...(record.kind === 'zpan'
      ? { session: createZpanSession(deps, credentialsSecret, record.id, record.credentialsEncrypted) }
      : {}),
    ...(record.kind === 'aliyundrive'
      ? { session: createAliyunDriveSession(deps, credentialsSecret, record.id, record.credentialsEncrypted) }
      : {}),
  }
}

function requireZpanAuthorization(credentials: StorageCredentialsInput): string {
  const authorization = credentials.authorization?.trim()
  if (!authorization) throw new ZpanAuthorizationError('Authorize Airtrove in ZPan before saving the storage.')
  return authorization
}

function requireAliyunDriveAuthorization(credentials: StorageCredentialsInput): string {
  const authorization = credentials.authorization?.trim()
  if (!authorization) {
    throw new AliyunDriveAuthorizationError('Authorize Airtrove in Aliyun Drive before saving the storage.')
  }
  return authorization
}

async function decryptStorageCredentials(
  secret: string,
  envelope: string,
  kind: StorageKind,
): Promise<StoredCredentials> {
  const payload = (await decryptConnectorPayload(secret, envelope)) as StoredCredentials | null
  if (!payload || typeof payload !== 'object') {
    throw new Error('Storage credentials are invalid.')
  }
  return normalizeCredentials(kind, payload)
}

// [spec: storages/new-credentials-after-new-secret]
async function readableCredentials(secret: string, envelope: string, kind: StorageKind): Promise<StoredCredentials> {
  try {
    return await decryptStorageCredentials(secret, envelope, kind)
  } catch (error) {
    if (error instanceof ConnectorCredentialsUnreadableError) return {}
    throw error
  }
}

function mergeCredentials(
  kind: StorageKind,
  existing: StoredCredentials,
  patch: Partial<StorageCredentialsInput>,
): StorageCredentialsInput {
  const merged: StoredCredentials = { ...existing }
  const keys: Array<Exclude<keyof StorageCredentialsInput, 'cookieCloud'>> = [
    'accessKeyId',
    'secretAccessKey',
    'sessionToken',
    'personalAccessToken',
    'clientId',
    'clientSecret',
    'refreshToken',
    'tenantId',
    'tokenEndpoint',
  ]
  for (const key of keys) {
    const incoming = patch[key]
    if (typeof incoming !== 'string') continue
    const trimmed = incoming.trim()
    if (trimmed) {
      merged[key] = trimmed
    } else if (['sessionToken', 'clientSecret', 'tenantId', 'tokenEndpoint'].includes(key)) {
      delete merged[key]
    }
  }
  return normalizeCredentials(kind, merged)
}

export function normalizeCredentials(kind: StorageKind, credentials: StoredCredentials): StoredCredentials {
  if (isCookieCloudPrimaryDrive(kind) && credentials.cookieCloud) {
    return { cookieCloud: true }
  }
  if (credentials.applicationToken && credentials.clientId && credentials.clientSecret) {
    return {
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      applicationToken: credentials.applicationToken,
    }
  }
  const driveSession = (
    kind === 'pikpak' ? (credentials.personalAccessToken ?? credentials.driveSession) : credentials.driveSession
  )?.trim()
  if (isDeviceDrive(kind) && credentials.clientId && credentials.refreshToken) {
    return {
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      refreshToken: credentials.refreshToken,
    }
  }
  if (isSessionDrive(kind)) {
    if (!driveSession || /[\r\n]/u.test(driveSession))
      throw new StorageValidationError('credentials.personalAccessToken', 'Sign in to the drive first.')
    return { driveSession }
  }
  if (kind === 's3') {
    const accessKeyId = credentials.accessKeyId?.trim()
    const secretAccessKey = credentials.secretAccessKey?.trim()
    if (!accessKeyId || !secretAccessKey) {
      throw new Error('S3 storage credentials require accessKeyId and secretAccessKey.')
    }
    return {
      accessKeyId,
      secretAccessKey,
      ...(credentials.sessionToken?.trim() ? { sessionToken: credentials.sessionToken.trim() } : {}),
    }
  }
  if (kind === 'zpan') {
    const clientId = credentials.clientId?.trim()
    const clientSecret = credentials.clientSecret?.trim()
    const refreshToken = credentials.refreshToken?.trim()
    if (!clientId || !clientSecret || !refreshToken) {
      throw new ZpanAuthorizationError('The ZPan storage is not authorized; authorize it again in Admin › Storages.')
    }
    return { clientId, clientSecret, refreshToken }
  }
  if (kind === 'aliyundrive') {
    const relay = credentials.relay?.trim()
    const clientId = credentials.clientId?.trim()
    const clientSecret = credentials.clientSecret?.trim()
    const refreshToken = credentials.refreshToken?.trim()
    if (relay && refreshToken) return { relay, refreshToken }
    if (!clientId || !clientSecret || !refreshToken) {
      throw new AliyunDriveAuthorizationError(
        'The Aliyun Drive storage is not authorized; authorize it again in Admin › Storages.',
      )
    }
    return { clientId, clientSecret, refreshToken }
  }
  if (kind === 'google_drive') {
    const clientId = credentials.clientId?.trim()
    const clientSecret = credentials.clientSecret?.trim()
    const refreshToken = credentials.refreshToken?.trim()
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('Google Drive storage credentials require clientId, clientSecret, and refreshToken.')
    }
    return {
      clientId,
      clientSecret,
      refreshToken,
      ...(credentials.tokenEndpoint?.trim() ? { tokenEndpoint: credentials.tokenEndpoint.trim() } : {}),
    }
  }
  const clientId = credentials.clientId?.trim()
  const refreshToken = credentials.refreshToken?.trim()
  if (!clientId || !refreshToken) {
    throw new Error('OneDrive storage credentials require clientId and refreshToken.')
  }
  return {
    clientId,
    refreshToken,
    ...(credentials.clientSecret?.trim() ? { clientSecret: credentials.clientSecret.trim() } : {}),
    ...(credentials.tenantId?.trim() ? { tenantId: credentials.tenantId.trim() } : {}),
    ...(credentials.tokenEndpoint?.trim() ? { tokenEndpoint: credentials.tokenEndpoint.trim() } : {}),
  }
}

function normalizePrefix(prefix: string | null | undefined): string | null {
  if (!prefix) return null
  const trimmed = prefix.trim().replace(/^\/+|\/+$/gu, '')
  return trimmed || null
}

function normalizeDirectories(
  input: StorageDirectoriesInput | null | undefined,
  existing?: StorageDirectories,
): StorageDirectories | undefined {
  if (input === null) return undefined
  if (input === undefined) return existing
  const merged: StorageDirectories = { ...(existing ?? {}) }
  for (const key of STORAGE_DIRECTORY_KEYS) {
    const raw = input[key]
    if (raw === undefined) continue
    if (raw === null) {
      delete merged[key]
      continue
    }
    const normalized = normalizeStorageDirectory(raw)
    if (normalized === null) {
      throw new StorageValidationError(`directories.${key}`, 'Directory path contains invalid segments or characters.')
    }
    if (!normalized || normalized === DEFAULT_STORAGE_DIRECTORIES[key]) {
      delete merged[key]
    } else {
      merged[key] = normalized
    }
  }
  if (hasConflictingAudioDirectories(merged)) {
    throw new StorageValidationError(
      'directories',
      'Music and audiobooks cannot use the same directory because audio files would be ambiguous on scan.',
    )
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function normalizeCapacityBytes(kind: StorageKind, value: number | null | undefined): number | null {
  if (value == null) return null
  if (kind !== 's3') {
    throw new StorageValidationError('capacityBytes', 'Capacity limit is only supported for S3 storages.')
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new StorageValidationError('capacityBytes', 'Capacity limit must be a positive integer in bytes.')
  }
  return value
}

function requireStoragesRepo(deps: StorageDeps) {
  if (!deps.storagesRepo) throw new ResourceUnavailableError('Storage repository is not configured.')
  return deps.storagesRepo
}

function toChoice(record: StorageRecord): StorageChoice {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    isDefault: record.isDefault,
    isEnabled: record.isEnabled,
    healthStatus: record.healthStatus,
  }
}

function normalizeFolderPath(value?: string | null): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim().replace(/^\/+|\/+$/gu, '')
  return trimmed || undefined
}

function assertPlaybackRoute(kind: StorageKind, route: PlaybackRoute, usesCookieCloud: boolean) {
  if (playbackRoutesOf(kind).includes(route) && !(route === 'direct' && usesCookieCloud)) return
  throw new StorageValidationError(
    'playbackRoute',
    route === 'direct'
      ? "This drive's links need its sign-in, so players cannot read them directly. Choose another playback line first."
      : 'This storage is always read directly.',
  )
}

function toSummary(record: StorageRecord): StorageSummary {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    endpoint: record.endpoint,
    bucket: record.bucket,
    region: record.region,
    prefix: record.prefix,
    ...(record.options.folderPath ? { folderPath: record.options.folderPath } : {}),
    directories: record.options.directories ?? {},
    capacityBytes: record.capacityBytes,
    forcePathStyle: record.options.forcePathStyle,
    isDefault: record.isDefault,
    isEnabled: record.isEnabled,
    credentialsConfigured: Boolean(record.credentialsEncrypted),
    ...(record.options.cookieCloud ? { cookieCloud: true } : {}),
    uploadRoute: uploadRoutesOf(record.kind).length > 0 ? (record.options.uploadRoute ?? 'direct') : null,
    playbackRoute:
      playbackRoutesOf(record.kind).length > 0 ? (record.options.playbackRoute ?? DEFAULT_PLAYBACK_ROUTE) : null,
    healthStatus: record.healthStatus,
    healthMessage: record.healthMessage,
    healthCheckedAt: record.healthCheckedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
