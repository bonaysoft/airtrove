import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceNotFoundError, StaleWriteError } from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import { patchStringMap } from '@server/modules/metadata'
import {
  assertWithinLimit,
  attachHostedDownload,
  CloudRefusedError,
  type HostedAttach,
  noteHostedFailure,
  noteHostedRefusal,
} from '@server/modules/platform'
import {
  type CreateDownloadInput,
  type CreateDownloadResult,
  type DownloaderChoice,
  type DownloaderDetails,
  type DownloaderHealth,
  type DownloaderInput,
  type DownloaderJoinCode,
  type DownloaderJoinCodeStatus,
  type DownloaderJoinInput,
  type DownloaderJoinResult,
  type DownloaderNode,
  type DownloaderNodeTotals,
  type DownloaderSummary,
  ENTITLEMENT_ENDED_ERROR,
  HOSTED_DOWNLOADER_KIND,
} from '@shared/types/acquisition'
import type { ConnectionPatch } from '@shared/types/common'
import { HOSTED_DOWNLOAD_SERVICE } from '@shared/types/platform'
import { NODE_TOTALS_CALLS, nodeTotals } from '../domain/node-rpc'
import {
  type DownloaderNodePresence,
  type DownloaderNodeRecord,
  type DownloaderRecord,
  DownloadSubmissionRejectedError,
  InvalidNodeProofError,
  type NodeProof,
  type ResolvedDownloadSource,
} from '../ports'
import type { Deps } from './deps'

const ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export async function listDownloaders(
  deps: Deps,
  options: { totals?: boolean } = {},
  now = Date.now(),
): Promise<DownloaderSummary[]> {
  const [records, activity] = await Promise.all([
    deps.downloadersRepo.list(),
    deps.downloadsRepo.activityByDownloader(new Date(now - ACTIVITY_WINDOW_MS).toISOString()),
  ])
  const byDownloader = new Map(activity.map(({ downloaderId, ...rest }) => [downloaderId, rest]))
  const totals = options.totals ? await Promise.all(records.map((record) => readNodeTotals(deps, record))) : null
  return records.map((record, index) => ({
    ...toSummary(deps, record),
    activity: byDownloader.get(record.id) ?? { activeCount: 0, unfinishedCount: 0, downloadBps: 0, weekBytes: 0 },
    ...(totals ? { totals: totals[index] ?? null } : {}),
  }))
}

const NODE_TOTALS_TIMEOUT_MS = 2_000

// [spec: downloads/nodes/node-totals]
async function readNodeTotals(deps: Deps, record: DownloaderRecord): Promise<DownloaderNodeTotals | null> {
  if (record.kind !== 'agent' || !record.node || record.healthStatus !== 'online' || !deps.downloaderHub) return null
  const answer = await deps.downloaderHub
    .callNode(record.id, null, NODE_TOTALS_CALLS, NODE_TOTALS_TIMEOUT_MS)
    .catch(() => null)
  return answer?.answered ? nodeTotals(answer.results) : null
}

export async function listDownloaderChoices(deps: Deps): Promise<DownloaderChoice[]> {
  const records = await deps.downloadersRepo.listEnabled()
  return records.map((record) => toChoice(deps, record))
}

export async function getDownloader(deps: Deps, id: string): Promise<DownloaderDetails | null> {
  const record = await deps.downloadersRepo.get(id)
  return record ? toDetails(deps, record) : null
}

export async function getDownloaderChoice(deps: Deps, id: string): Promise<DownloaderChoice | null> {
  const record = await deps.downloadersRepo.getEnabled(id)
  return record ? toChoice(deps, record) : null
}

export class ManagedDownloaderError extends Error {
  constructor() {
    super('The hosted downloader is managed by the license and cannot be changed.')
    this.name = 'ManagedDownloaderError'
  }
}

export async function countedDownloadNodes(deps: Pick<Deps, 'downloadersRepo'>): Promise<string[]> {
  return (await deps.downloadersRepo.list())
    .filter((item) => item.kind !== HOSTED_DOWNLOADER_KIND)
    .map((item) => item.node?.nodeName || item.description || item.kind)
}

export async function createDownloader(deps: Deps, input: DownloaderInput): Promise<DownloaderSummary> {
  await assertWithinLimit(deps, 'downloadNodes', async () => (await countedDownloadNodes(deps)).length)
  return toSummary(deps, await deps.downloadersRepo.create(input))
}

export async function updateDownloader(
  deps: Deps,
  id: string,
  input: ConnectionPatch<DownloaderInput>,
): Promise<DownloaderSummary | null> {
  const current = await deps.downloadersRepo.get(id)
  if (!current) return null
  if (current.kind === HOSTED_DOWNLOADER_KIND) throw new ManagedDownloaderError()
  const merged: DownloaderInput = {
    description: input.description === null ? undefined : (input.description ?? current.description ?? undefined),
    kind: input.kind ?? current.kind,
    endpoint: input.endpoint ?? current.config.endpoint,
    credentials: patchStringMap(current.config.credentials, input.credentials),
    options: patchStringMap(current.config.options, input.options),
    enabled: input.enabled ?? current.enabled,
  }
  const record = await deps.downloadersRepo.update(id, merged, current.updatedAt)
  if (!record) throw new StaleWriteError()
  if (current.enabled && !record.enabled) await deps.downloaderHub?.closeSessions(id)
  return toSummary(deps, record)
}

export async function deleteDownloader(deps: Deps, id: string): Promise<boolean> {
  const current = await deps.downloadersRepo.get(id)
  if (!current) return false
  if (current.kind === HOSTED_DOWNLOADER_KIND) throw new ManagedDownloaderError()
  const deleted = await deps.downloadersRepo.delete(id, current.updatedAt)
  if (!deleted && (await deps.downloadersRepo.get(id))) throw new StaleWriteError()
  if (deleted) await deps.downloaderHub?.closeSessions(id)
  return deleted
}

export async function submitDownload(
  deps: Deps,
  input: CreateDownloadInput,
  idempotencyKey?: string,
): Promise<CreateDownloadResult> {
  const downloader = await deps.downloadersRepo.getEnabled(input.downloaderId)
  if (!downloader) throw new DownloadSubmissionRejectedError('Downloader is not available.')
  const gateway = deps.downloaderGateways[downloader.kind]
  const resolvedInput = { ...input, ...(await resolveDownloadSource(deps, input)) }
  if (!gateway.supportedSourceTypes.includes(resolvedInput.sourceType)) {
    const source = resolvedInput.sourceType === 'http' ? 'HTTP file' : resolvedInput.sourceType.replace('_', ' ')
    throw new DownloadSubmissionRejectedError(`${downloader.kind} does not support ${source} downloads.`)
  }

  if (idempotencyKey) await gateway.submit(downloader.config, resolvedInput, idempotencyKey)
  else await gateway.submit(downloader.config, resolvedInput)

  return { downloaderId: downloader.id, status: 'submitted' }
}

export async function resolveDownloadSource(
  deps: Deps,
  input: ResolvedDownloadSource,
  asMagnet = false,
): Promise<ResolvedDownloadSource> {
  if (input.sourceType !== 'torrent_url' && input.sourceType !== 'http') return input

  const records = await deps.indexersRepo.listEnabled()
  const matchingIndexers = records.filter((indexer) =>
    deps.indexerGateways[indexer.kind].matchesDownloadUrl(indexer.config, input.uri),
  )
  if (input.sourceType === 'http') {
    const [indexer] = matchingIndexers
    const fileUrl = indexer && deps.indexerGateways[indexer.kind].fileUrl
    return fileUrl ? { sourceType: 'http', uri: await fileUrl(indexer.config, input.uri) } : input
  }
  if (matchingIndexers.length === 0) return asMagnet ? deps.downloadSourceContent.resolveTorrentLink(input.uri) : input

  for (const indexer of matchingIndexers) {
    const resolved = await deps.indexerGateways[indexer.kind].resolveDownloadSource(indexer.config, input.uri, asMagnet)
    if (resolved) return resolved
  }

  throw new DownloadSubmissionRejectedError('Prowlarr download URL could not be resolved.')
}

export async function checkDownloaderHealth(deps: Deps, id: string): Promise<DownloaderHealth | null> {
  const downloader = await deps.downloadersRepo.get(id)
  if (!downloader) return null

  const checkedAt = new Date().toISOString()
  const result = await probeDownloader(deps, downloader)
  const updated = await deps.downloadersRepo.setHealth(id, { ...result, checkedAt })
  if (!updated) return null

  return {
    status: updated.healthStatus === 'online' ? 'online' : 'offline',
    message: updated.healthMessage || result.message,
    checkedAt: updated.healthCheckedAt || checkedAt,
  }
}

async function probeDownloader(
  deps: Deps,
  downloader: DownloaderRecord,
): Promise<{ status: 'online' | 'offline'; message: string }> {
  if (!deps.downloaderHub) {
    return { status: 'offline', message: 'Downloader hub is not configured.' }
  }
  try {
    const hubStatus = await deps.downloaderHub.getStatus(downloader.id)
    if (hubStatus.online) {
      const version = hubStatus.agentVersion ? ` (${hubStatus.agentVersion})` : ''
      return { status: 'online', message: `Agent connected${version}.` }
    }
    return { status: 'offline', message: 'No agent connected.' }
  } catch (error) {
    return {
      status: 'offline',
      message: error instanceof Error ? error.message : 'Agent hub check failed.',
    }
  }
}

export async function recordNodePresence(
  deps: Deps,
  downloaderId: string,
  presence: DownloaderNodePresence,
): Promise<void> {
  await deps.downloadersRepo.recordNodePresence(downloaderId, {
    ...presence,
    agentVersion: presence.agentVersion?.trim() || null,
    ...(presence.agentCommit !== undefined ? { agentCommit: presence.agentCommit?.trim().slice(0, 100) || null } : {}),
    platform: presence.platform?.trim().slice(0, 100) || null,
    capabilities: presence.capabilities ? nodeCapabilities(presence.capabilities) : null,
  })
}

const MAX_NODE_CAPABILITIES = 32

function nodeCapabilities(reported: readonly string[]): string[] {
  const names = reported.map((name) => name.trim().slice(0, 64)).filter(Boolean)
  return [...new Set(names)].slice(0, MAX_NODE_CAPABILITIES)
}

const JOIN_CODE_PREFIX = 'akj_'
const JOIN_CODE_TTL_MS = 24 * 60 * 60 * 1000
const NODE_PROOF_ISSUER = 'node'
const NODE_PROOF_REPLAY_SECONDS = 300

export class InvalidJoinCodeError extends Error {}
export class DownloaderDisabledError extends Error {}

export async function issueDownloaderJoinCode(
  deps: Deps,
  downloaderId: string,
  instanceUrl: string,
  now = Date.now(),
): Promise<DownloaderJoinCode> {
  const current = await deps.downloadersRepo.get(downloaderId)
  if (!current) throw new ResourceNotFoundError('Downloader not found.')
  if (current.kind === HOSTED_DOWNLOADER_KIND) throw new ManagedDownloaderError()
  return issueJoinCode(deps, downloaderId, instanceUrl, JOIN_CODE_TTL_MS, now)
}

export async function issueJoinCode(
  deps: Deps,
  downloaderId: string,
  instanceUrl: string,
  ttlMs: number,
  now: number,
): Promise<DownloaderJoinCode> {
  const joinCode = `${JOIN_CODE_PREFIX}${randomBase64Url(32)}`
  const expiresAt = now + ttlMs
  const id = generateUuidV7()
  await deps.downloadersRepo.issueJoinCode({ id, downloaderId, codeHash: await hashSecret(joinCode), expiresAt, now })
  return { id, joinCode, instanceUrl, expiresAt: new Date(expiresAt).toISOString() }
}

export async function getDownloaderJoinCode(
  deps: Deps,
  downloaderId: string,
  id: string,
): Promise<DownloaderJoinCodeStatus | null> {
  const code = await deps.downloadersRepo.getJoinCode(downloaderId, id)
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())
  return code
    ? {
        id: code.id,
        downloaderId,
        expiresAt: new Date(code.expiresAt).toISOString(),
        usedAt: iso(code.usedAt),
        revokedAt: iso(code.revokedAt),
      }
    : null
}

export async function getDownloaderNode(
  deps: Deps,
  downloaderId: string,
  keyThumbprint: string,
): Promise<DownloaderNode | null> {
  const node = (await deps.downloadersRepo.get(downloaderId))?.nodes.find(
    (item) => item.keyThumbprint === keyThumbprint,
  )
  return node ? toNode(node) : null
}

export async function joinDownloader(
  deps: Deps,
  input: DownloaderJoinInput,
  request: { method: string; url: string; proof: string | undefined },
  now = Date.now(),
): Promise<DownloaderJoinResult> {
  const proof = await verifyNodeProof(deps, request, now)
  if (proof.publicKey.x !== input.nodePublicKey.x) {
    throw new InvalidNodeProofError('The node public key is not the key that signed the proof.')
  }
  const agentCommit = input.agentCommit?.trim() || null
  const node: DownloaderNodeRecord = {
    id: generateUuidV7(),
    publicKey: proof.publicKey,
    keyThumbprint: proof.keyThumbprint,
    nodeName: input.nodeName?.trim() || null,
    agentVersion: input.agentVersion?.trim() || null,
    ...(agentCommit !== null ? { agentCommit } : {}),
    platform: input.platform?.trim() || null,
    capabilities: null,
    joinedAt: new Date(now).toISOString(),
    lastSeenAt: null,
  }
  const downloader = await bindWithJoinCode(deps, input.joinCode, node, now)
  if (downloader.kind !== HOSTED_DOWNLOADER_KIND) {
    for (const previous of downloader.nodes) {
      if (previous.keyThumbprint !== proof.keyThumbprint) {
        await deps.downloaderHub?.closeSessions(downloader.id, previous.keyThumbprint)
      }
    }
  }

  const origin = new URL(request.url).origin
  return {
    downloaderId: downloader.id,
    links: { node: `${origin}/api/downloaders/${downloader.id}/nodes/${encodeURIComponent(proof.keyThumbprint)}` },
    sessionUrl: `${toWebSocketOrigin(origin)}/api/downloaders/${downloader.id}/session`,
    nodeKeyThumbprint: proof.keyThumbprint,
  }
}

async function bindWithJoinCode(
  deps: Deps,
  joinCode: string,
  node: DownloaderNodeRecord,
  now: number,
): Promise<DownloaderRecord> {
  const code = await deps.downloadersRepo.findJoinCode(await hashSecret(joinCode), now)
  if (!code) throw new InvalidJoinCodeError('The join code is unknown, used or expired.')
  const downloader = await deps.downloadersRepo.get(code.downloaderId)
  if (!downloader) throw new InvalidJoinCodeError('The join code is unknown, used or expired.')
  if (!downloader.enabled) throw new DownloaderDisabledError('The downloader is disabled.')
  const bound = await deps.downloadersRepo.bindNode({
    joinCodeId: code.id,
    downloaderId: downloader.id,
    node,
    replace: downloader.kind !== HOSTED_DOWNLOADER_KIND,
    now,
  })
  if (!bound) throw new InvalidJoinCodeError('The join code is unknown, used or expired.')
  return downloader
}

export async function authenticateNodeSession(
  deps: Deps,
  downloaderId: string,
  request: { method: string; url: string; proof: string | undefined },
  now = Date.now(),
): Promise<{ downloaderId: string; keyThumbprint: string; nodeId: string } | null> {
  const proof = await verifyNodeProof(deps, request, now)
  const record = await deps.downloadersRepo.get(downloaderId)
  const node = record?.nodes.find((item) => item.keyThumbprint === proof.keyThumbprint)
  if (!record?.enabled || !node) return null
  return { downloaderId: record.id, keyThumbprint: proof.keyThumbprint, nodeId: node.id }
}

async function verifyNodeProof(
  deps: Deps,
  request: { method: string; url: string; proof: string | undefined },
  now: number,
): Promise<NodeProof> {
  const proof = await deps.nodeProofVerifier.verify(request.proof, request)
  const accepted = await deps.leases.acquire(
    `dpop-proof:${NODE_PROOF_ISSUER}:${proof.keyThumbprint}:${proof.jti}`,
    proof.keyThumbprint,
    now,
    (proof.iat + NODE_PROOF_REPLAY_SECONDS) * 1000,
  )
  if (!accepted) throw new InvalidNodeProofError('The DPoP proof was already used.')
  return proof
}

function toWebSocketOrigin(origin: string): string {
  return origin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:')
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_')
}

function toNode(node: DownloaderNodeRecord): DownloaderNode {
  return {
    keyThumbprint: node.keyThumbprint,
    nodeName: node.nodeName,
    joinedAt: node.joinedAt,
    agentVersion: node.agentVersion,
    ...(node.agentCommit !== undefined ? { agentCommit: node.agentCommit } : {}),
    platform: node.platform,
    capabilities: node.capabilities ?? [],
    lastSeenAt: node.lastSeenAt,
  }
}

function toSummary(deps: Deps, record: DownloaderRecord): DownloaderSummary {
  return {
    id: record.id,
    description: record.description,
    kind: record.kind,
    supportedSourceTypes: [...deps.downloaderGateways[record.kind].supportedSourceTypes],
    endpoint: record.config.endpoint,
    enabled: record.enabled,
    healthStatus: record.healthStatus,
    healthMessage: record.healthMessage,
    healthCheckedAt: record.healthCheckedAt,
    node: record.node ? toNode(record.node) : null,
    ...(record.attachment ? { attachment: record.attachment } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function toChoice(deps: Deps, record: DownloaderRecord): DownloaderChoice {
  return {
    id: record.id,
    description: record.description,
    kind: record.kind,
    supportedSourceTypes: [...deps.downloaderGateways[record.kind].supportedSourceTypes],
    enabled: record.enabled,
    healthStatus: record.healthStatus,
  }
}

function toDetails(deps: Deps, record: DownloaderRecord): DownloaderDetails {
  return {
    ...toSummary(deps, record),
    configuredCredentials: Object.keys(record.config.credentials).sort(),
    options: record.config.options,
  }
}

const HOSTED_JOIN_CODE_TTL_MS = 60 * 60 * 1000
const HOSTED_DOWNLOADER_DESCRIPTION = 'Hosted download'
const HOSTED_RECOVERY_COOLDOWN_MS = 2 * 60 * 1000
const HOSTED_RECOVERY_LEASE_KEY = 'hosted-downloader-recovery'

export async function recoverOfflineHostedDownloader(
  deps: Deps,
  downloader: Pick<DownloaderRecord, 'id' | 'kind'>,
  now = Date.now(),
): Promise<void> {
  if (downloader.kind !== HOSTED_DOWNLOADER_KIND) return
  const run = async () => {
    try {
      const registration = await deps.siteSettings.get('cloud_registration')
      const endpoint = registration?.services.find((item) => item.key === HOSTED_DOWNLOAD_SERVICE)?.endpoint ?? null
      if (!endpoint) return
      const acquired = await deps.leases.acquire(
        HOSTED_RECOVERY_LEASE_KEY,
        downloader.id,
        now,
        now + HOSTED_RECOVERY_COOLDOWN_MS,
      )
      if (!acquired) return
      await followLicense(deps, { hostedDownloadEndpoint: endpoint }, now)
    } catch (error) {
      console.warn('Could not recover offline hosted downloader', error)
    }
  }
  if (deps.defer) deps.defer(run)
  else await run()
}

export async function followLicense(
  deps: Deps,
  synced: { hostedDownloadEndpoint: string | null },
  now = Date.now(),
): Promise<void> {
  const endpoint = synced.hostedDownloadEndpoint
  if (!endpoint) {
    await endHostedDownload(deps, now)
    await noteHostedRefusal(deps, null, now)
    await noteHostedFailure(deps, null, now)
    return
  }
  try {
    await provisionHostedDownload(deps, (input) => attachHostedDownload(deps, endpoint, input), now)
    await noteHostedRefusal(deps, null, now)
    await noteHostedFailure(deps, null, now)
  } catch (error) {
    if (error instanceof CloudRefusedError && error.reason !== 'instance-claimed') {
      await noteHostedRefusal(deps, error.reason, now)
      await noteHostedFailure(deps, null, now)
      return
    }
    await noteHostedFailure(deps, error, now)
    throw error
  }
}

async function provisionHostedDownload(deps: Deps, attach: HostedAttach, now: number) {
  const timestamp = new Date(now).toISOString()
  const existing = await deps.downloadersRepo.ensureHosted({
    description: HOSTED_DOWNLOADER_DESCRIPTION,
    now: timestamp,
  })
  const downloader = existing.enabled
    ? existing
    : ((await deps.downloadersRepo.provisionHosted(existing.id, existing.attachment, timestamp)) ?? existing)
  const attachWith = async (withCode: boolean) => {
    const joinCode = withCode
      ? (await issueJoinCode(deps, downloader.id, deps.licensing.instanceUrl, HOSTED_JOIN_CODE_TTL_MS, now)).joinCode
      : undefined
    return attach({ downloaderId: downloader.id, ...(joinCode ? { joinCode } : {}) })
  }
  const withCode = downloader.nodes.length === 0
  let attachment = await attachWith(withCode)
  if (!withCode && (attachment.nodes?.length ?? 1) < (attachment.nodesWanted ?? 1)) attachment = await attachWith(true)
  await deps.downloadersRepo.provisionHosted(downloader.id, attachment, timestamp)
}

async function endHostedDownload(deps: Deps, now: number) {
  const hosted = await deps.downloadersRepo.getHosted()
  if (!hosted) return
  await deps.downloadersRepo.revokeHosted(hosted.id, now)
  await deps.downloaderHub?.closeSessions(hosted.id)
  const failed = await deps.downloadsRepo.failUnfinished(
    hosted.id,
    ENTITLEMENT_ENDED_ERROR,
    new Date(now).toISOString(),
  )
  for (const download of failed) await deps.streamBuffer?.deleteDownload(download.id)
}
