import type { HashSet, HashType } from '@server/kernel/domain/hash-set'
import type { JobKind, JobStatus } from '@shared/jobs'
import type {
  CloudAccount,
  CloudLicense,
  CloudLinks,
  CloudRegistrationKey,
  CloudService,
  SiteSettingKey,
  SiteSettingValues,
} from '@shared/settings'
import type {
  HashCacheSettings,
  HostedAttachment,
  HostedQueueReason,
  HostedRefusal,
  HostedTaskClass,
  LatestRelease,
  LiveEvent,
} from '@shared/types/platform'

export interface SiteSettingRow {
  key: SiteSettingKey
  value: string | null
  valueEncrypted: string | null
}

export interface SiteSettingsRepo {
  getMany(keys: readonly SiteSettingKey[]): Promise<SiteSettingRow[]>
  put(row: SiteSettingRow, now: number): Promise<void>
  putIfAbsent(row: SiteSettingRow, now: number): Promise<SiteSettingRow>
  raise(key: SiteSettingKey, value: number, now: number): Promise<void>
  patch(key: SiteSettingKey, fields: object, now: number): Promise<void>
  delete(keys: readonly SiteSettingKey[], now: number): Promise<void>
}

export interface SecretSealer {
  seal(value: unknown): Promise<string>
  open(envelope: string): Promise<unknown>
  isSealed(value: string): boolean
}

type NumericSiteSettingKey = {
  [K in SiteSettingKey]: SiteSettingValues[K] extends number ? K : never
}[SiteSettingKey]

export interface SiteSettings {
  get<K extends SiteSettingKey>(key: K): Promise<SiteSettingValues[K] | null>
  getMany<K extends SiteSettingKey>(keys: readonly K[]): Promise<Partial<Pick<SiteSettingValues, K>>>
  set<K extends SiteSettingKey>(key: K, value: SiteSettingValues[K], now: number): Promise<void>
  getOrInsert<K extends SiteSettingKey>(key: K, value: SiteSettingValues[K], now: number): Promise<SiteSettingValues[K]>
  raise(key: NumericSiteSettingKey, value: number, now: number): Promise<void>
  patch(key: 'hash_cache', fields: Partial<SiteSettingValues['hash_cache']>, now: number): Promise<void>
  delete(keys: readonly SiteSettingKey[], now: number): Promise<void>
}

export interface Job<Payload = unknown, Progress = unknown, Result = unknown> {
  id: string
  kind: JobKind
  dedupeKey: string | null
  payload: Payload
  progress: Progress | null
  status: JobStatus
  attempts: number
  runAfter: number
  leaseOwner: string | null
  leaseExpiresAt: number | null
  result: Result | null
  error: string | null
  requestedByUserId: string | null
  startedAt: number | null
  finishedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface JobsRepo {
  replaceActivePayload(id: string, expected: unknown, next: unknown, owner?: string): Promise<Job | null>
  reportProgress(id: string, owner: string, progress: unknown, now: number): Promise<Job | null>
  insert(job: Job): Promise<boolean>
  get(id: string): Promise<Job | null>
  list(input: { kind: JobKind; page: number; pageSize: number }): Promise<{ items: Job[]; total: number }>
  listRecentByKeys(kind: JobKind, keys: readonly string[], limit: number): Promise<Job[]>
  listUnfinished(kind: JobKind, limit: number): Promise<Job[]>
  claim(id: string, owner: string, now: number, leaseExpiresAt: number): Promise<Job | null>
  renew(id: string, owner: string, now: number, leaseExpiresAt: number): Promise<boolean>
  requeue(
    id: string,
    owner: string,
    patch: { runAfter: number; resetAttempts: boolean; progress?: unknown; now: number },
  ): Promise<Job | null>
  finish(
    id: string,
    owner: string,
    patch: { status: 'succeeded' | 'failed'; progress?: unknown; result: unknown; error: string | null; now: number },
  ): Promise<Job | null>
  failQueued(id: string, error: string, now: number): Promise<boolean>
  purgeFinished(kinds: readonly JobKind[], createdBefore: number): Promise<number>
}

export interface JobQueue {
  send(jobId: string, delaySeconds?: number): Promise<void>
}

export type EventPayload = Readonly<Record<string, string | number | boolean | null | readonly (string | number)[]>>

export interface DomainEvent<Payload extends EventPayload = EventPayload> {
  readonly name: string
  readonly payload: Payload
}

export interface Events {
  publish(event: DomainEvent): Promise<void>
}

export interface Leases {
  acquire(key: string, owner: string, now: number, expiresAt: number): Promise<boolean>
  release(key: string, owner: string, now: number): Promise<void>
  purgeExpired(expiredBefore: number): Promise<number>
}

export interface CloudSync {
  instanceId: string
  account: CloudAccount | null
  services: CloudService[]
  links: CloudLinks | null
  license: CloudLicense | null
  rules: { certificate: string; refreshAfter: string } | null
}

export interface CloudClaim {
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
}

export type InstanceKey = CloudRegistrationKey

export type CloudCertificateImageResult =
  | { status: 'ok'; svg: string; sha256: string | null }
  | { status: 'not-modified' }

export interface HashCachePermitClaims {
  endpoint: string
  instanceId: string
  nodeThumbprint: string
  now: number
}

export type HashKey =
  | { size: number; hash: { type: Exclude<HashType, 'part4mMd5' | 'part10mMd5'>; value: string } }
  | { torrentFile: { infoHash: string; path: string } }

export interface HashAnswer {
  size: number
  hashes: HashSet
}

export type HashOutcomeResult = 'hit' | 'miss' | 'landing-passed' | 'landing-failed'

export interface HashOutcome {
  lookupId: string
  drive: string
  result: HashOutcomeResult
  hashes: HashSet
}

export interface HashCache {
  lookUp(key: InstanceKey, endpoint: string, lookupId: string, hashKey: HashKey): Promise<HashAnswer | null>
  putOutcome(key: InstanceKey, endpoint: string, outcome: HashOutcome): Promise<void>
  readSettings(key: InstanceKey, endpoint: string): Promise<HashCacheSettings>
  saveSettings(
    key: InstanceKey,
    endpoint: string,
    settings: Pick<HashCacheSettings, 'isReporting'>,
  ): Promise<HashCacheSettings>
  signPermit(key: InstanceKey, claims: HashCachePermitClaims): Promise<{ permit: string; expiresIn: number }>
}

export class HashCacheRefusedError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message)
    this.name = 'HashCacheRefusedError'
  }
}

export interface Cloud {
  hashCache: HashCache
  generateKey(): Promise<InstanceKey>
  register(key: InstanceKey, input: { instanceUrl: string; version: string }): Promise<{ instanceId: string }>
  claim(key: InstanceKey): Promise<CloudClaim>
  sync(key: InstanceKey, input: { instanceUrl: string; version: string }): Promise<CloudSync>
  fetchCertificateImage(key: InstanceKey, url: string, etag?: string): Promise<CloudCertificateImageResult>
  attach(
    key: InstanceKey,
    serviceEndpoint: string,
    input: { instanceUrl: string; joinUrl: string; downloaderId: string; joinCode?: string },
  ): Promise<HostedAttachment>
  submitTask(key: InstanceKey, task: HostedTaskRef): Promise<HostedTaskState>
  resumeTask(key: InstanceKey, task: HostedTaskRef): Promise<HostedTaskState>
  withdrawTask(key: InstanceKey, task: HostedTaskRef): Promise<void>
}

export interface HostedTaskRef {
  serviceEndpoint: string
  attachmentId: string
  downloadId: string
  class: HostedTaskClass
}

export interface HostedTaskState {
  downloadId: string
  status: 'queued' | 'starting' | 'running' | 'paused'
  reason?: HostedQueueReason
}

export interface Licensing {
  cloud: Cloud
  instanceUrl: string
  version: string
}

export type CloudRefusal = HostedRefusal | 'instance-claimed'

export class CloudRefusedError extends Error {
  constructor(
    readonly reason: CloudRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'CloudRefusedError'
  }
}

export class CloudUnauthorizedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CloudUnauthorizedError'
  }
}

export class CloudUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CloudUnavailableError'
  }
}

export interface HostedUsageRecord {
  period: string
  downloadedBytes: number
  uploadedBytes: number
}

export type HostedAttach = (input: { downloaderId: string; joinCode?: string }) => Promise<HostedAttachment>

export const LIVE_HUB_NAME = 'live'

export type LiveAudience = 'members' | 'admins' | { members: readonly string[] }

export type LiveCloseTarget = { sessionId: string } | { userId: string }

export interface LiveEventsGateway {
  publish(event: LiveEvent, audience: LiveAudience): Promise<{ listeners: number }>
  close?(target: LiveCloseTarget): Promise<{ closed: number }>
}

export type UpstreamBase = { committedAt: string } | 'unknown' | 'unavailable'

export interface ReleaseCatalog {
  latest(): Promise<LatestRelease | null>
  upstreamBase(commit: string): Promise<UpstreamBase>
}

export interface Platform {
  siteSettings: SiteSettings
  licenseRulesKey?: string
  siteSettingsRepo: SiteSettingsRepo
  secretSealer: SecretSealer
  jobsRepo: JobsRepo
  jobQueue: JobQueue
  leases: Leases
  liveEvents?: LiveEventsGateway
  releases?: ReleaseCatalog
}
