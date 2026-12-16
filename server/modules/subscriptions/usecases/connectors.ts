import type { Env } from '@server/env'
import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { MetadataBusyError, ResourceConflictError, ResourceNotFoundError, StaleWriteError } from '@server/kernel/errors'
import { musicPlatformCanDownload, refreshMusicSourceAvailability } from '@server/modules/acquisition'
import { hashSecret } from '@server/modules/identity'
import type { SongInput } from '@server/modules/library'
import { noteMetadataBusy } from '@server/modules/metadata'
import { type NotificationPayload, notify } from '@server/modules/notifications'
import {
  ConnectorCredentialsUnreadableError,
  dispatchJob,
  enqueueJob,
  type Job,
  type JobOutcome,
  latestJob,
} from '@server/modules/platform'
import { givePlaylistCover, songInput } from '@server/modules/shelf'
import type { ConnectorAuthMode, ConnectorCapability } from '@shared/types/acquisition'
import type { MusicCollectionSummary } from '@shared/types/shelf'
import {
  type ConnectorSummary,
  type ConnectorSyncJobSummary,
  type ConnectorSyncResult,
  type DoubanConnectorInput,
  IMPORT_POLICIES,
  type ImportPolicy,
  type LibraryImportSyncResult,
  type MusicPlaylistSyncResult,
} from '@shared/types/subscriptions'
import type {
  ConnectorRecord,
  MusicPlaylistTrack,
  MusicProfileSource,
  MusicRelease,
  SubscriptionRecord,
} from '../ports'
import type { Deps } from './deps'
import { checkSubscription } from './subscription-check'
import { playlistExternalId, playlistKey } from './synced-playlists'

const CONNECTOR_DEFINITIONS = {
  douban: { authModes: ['profile'], capabilities: ['library.import'] },
  trakt: { authModes: ['device'], capabilities: ['library.import'] },
} as const

const FILM_CONNECTORS = new Set(['douban', 'trakt'])

export function musicConnectorDefinition(
  deps: Deps,
  kind: string,
): { authModes: ConnectorAuthMode[]; capabilities: ConnectorCapability[] } {
  return {
    authModes: ['profile'],
    capabilities: [
      'music.playlists.read',
      ...(musicPlatformCanDownload(deps.musicPlatforms.get(kind)) ? (['music.tracks.download'] as const) : []),
    ],
  }
}

export function connectorPolicy(
  record: Pick<ConnectorRecord, 'kind' | 'settings'>,
  account: Pick<SubscriptionRecord, 'action'> | null = null,
): ImportPolicy | null {
  if (!FILM_CONNECTORS.has(record.kind)) return null
  if (account) return account.action === 'request' ? 'request' : 'save'
  const value = record.settings.requestPolicy
  return (IMPORT_POLICIES as readonly string[]).includes(value ?? '') ? (value as ImportPolicy) : 'save'
}

async function accountSubscription(
  deps: Deps,
  connector: ConnectorRecord,
  policy?: ImportPolicy,
): Promise<SubscriptionRecord> {
  const current = await deps.subscriptionsRepo.find(connector.userId, 'account', connector.kind)
  const own = current?.connectorId === connector.id ? current : null
  const action = (policy ?? connectorPolicy(connector, own)) === 'request' ? 'request' : 'mark'
  if (own) {
    if (own.action === action) return own
    return (await deps.subscriptionsRepo.update(own.id, { action }, Date.now())) ?? own
  }
  if (current) await deps.subscriptionsRepo.remove(current.id)
  const now = Date.now()
  const created = await deps.subscriptionsRepo.create({
    id: generateUuidV7(now),
    userId: connector.userId,
    source: 'account',
    sourceKey: connector.kind,
    itemId: null,
    connectorId: connector.id,
    listId: null,
    action,
    scope: null,
    bookFormats: null,
    title: null,
    url: null,
    frequency: null,
    newCount: 0,
    lastResult: null,
    lastError: null,
    nextCheckAt: null,
    checkedAt: null,
    createdAt: now,
    updatedAt: now,
  })
  return (
    created ?? ((await deps.subscriptionsRepo.find(connector.userId, 'account', connector.kind)) as SubscriptionRecord)
  )
}

const MUSIC_RELEASE_METADATA_TTL_MS = 30 * 24 * 60 * 60 * 1000

export type ConnectorSyncTrigger = 'scheduled' | 'manual' | 'login'

export async function listConnectors(deps: Deps, userId: string): Promise<ConnectorSummary[]> {
  const accounts = await deps.subscriptionsRepo.listForUser(userId, ['account'])
  return Promise.all(
    (await deps.connectorsRepo.list(userId)).map(async (record) => {
      if (!FILM_CONNECTORS.has(record.kind)) return toConnectorSummary(deps, record)
      const account = accounts.find((subscription) => subscription.connectorId === record.id) ?? null
      const items = account ? [...(await deps.subscriptionsRepo.items(account.id)).values()] : []
      const watched = items.filter((item) => item.state === 'watched').length
      return toConnectorSummary(deps, record, { saved: items.length - watched, watched }, account)
    }),
  )
}

export async function saveDoubanConnector(
  deps: Deps,
  userId: string,
  input: DoubanConnectorInput,
): Promise<ConnectorSummary> {
  const profileId = normalizeDoubanProfileId(input.profileId)
  const current = await deps.connectorsRepo.findByKind(userId, 'douban')
  const record = await deps.connectorsRepo.save(userId, 'douban', {
    externalAccountId: profileId,
    displayName: profileId,
    avatarUrl: null,
    settings: {
      ...current?.settings,
      requestPolicy: input.requestPolicy ?? (current ? (connectorPolicy(current) ?? 'save') : 'save'),
    },
    credentialsEncrypted: null,
    status: 'connected',
    enabled: input.enabled,
  })
  const account = await accountSubscription(deps, record, connectorPolicy(record) ?? 'save')
  return toConnectorSummary(deps, record, null, account)
}

export async function updateConnector(
  deps: Deps,
  userId: string,
  id: string,
  input: { enabled?: boolean; requestPolicy?: ImportPolicy },
): Promise<ConnectorSummary | null> {
  const current = await deps.connectorsRepo.get(userId, id)
  if (!current) return null
  if (input.requestPolicy && !FILM_CONNECTORS.has(current.kind)) throw new ConnectorPolicyUnsupportedError()
  const record = await deps.connectorsRepo.updateState(
    userId,
    id,
    {
      enabled: input.enabled,
      ...(input.requestPolicy ? { settings: { ...current.settings, requestPolicy: input.requestPolicy } } : {}),
    },
    current.updatedAt,
  )
  if (!record && (await deps.connectorsRepo.get(userId, id))) throw new StaleWriteError()
  if (!record) return null
  const account = FILM_CONNECTORS.has(record.kind) ? await accountSubscription(deps, record, input.requestPolicy) : null
  return toConnectorSummary(deps, record, null, account)
}

export async function deleteConnector(deps: Deps, userId: string, id: string) {
  const current = await deps.connectorsRepo.get(userId, id)
  if (!current) return false
  const subscriptions = await deps.subscriptionsRepo.listForConnector(id)
  const deleted = await deps.connectorsRepo.delete(userId, id, current.updatedAt)
  if (!deleted && (await deps.connectorsRepo.get(userId, id))) throw new StaleWriteError()
  if (deleted) {
    for (const subscription of subscriptions) {
      await deps.subscriptionsRepo.remove(subscription.id)
      if (subscription.listId) await deps.playlistsRepo.delete(subscription.listId)
    }
  }
  return deleted
}

export async function syncConnector(
  deps: Deps,
  env: Env,
  userId: string,
  id: string,
  trigger: ConnectorSyncTrigger = 'scheduled',
): Promise<ConnectorSyncResult> {
  const connector = await deps.connectorsRepo.get(userId, id)
  if (!connector) throw new Error('Connector was not found.')
  try {
    const result = FILM_CONNECTORS.has(connector.kind)
      ? await syncAccount(deps, env, connector)
      : await syncMusicPlaylists(deps, env, connector, trigger !== 'scheduled')
    await deps.connectorsRepo.markSynced(connector.id, result, null)
    return result
  } catch (error) {
    if (await noteMetadataBusy(deps, error, Date.now())) throw error
    const providerMessage = error instanceof Error ? error.message : 'Connector sync failed.'
    await deps.connectorsRepo.markSynced(
      connector.id,
      null,
      error instanceof MusicProfileGoneError ? MUSIC_PROFILE_GONE : 'Connector synchronization failed.',
    )
    if (
      connector.kind === 'trakt' &&
      connector.status !== 'reauth_required' &&
      (error instanceof ConnectorCredentialsUnreadableError || /expired|session|login/i.test(providerMessage))
    ) {
      await deps.connectorsRepo.updateState(userId, connector.id, { status: 'reauth_required' })
      await notify(deps, {
        event: 'connector-expired',
        requesterId: userId,
        payload: { title: connectorName(connector) },
      })
    }
    throw new ConnectorSyncQueueError()
  }
}

export interface ConnectorSyncPayload {
  userId: string
  connectorId: string
  requestHash: string
}
type ConnectorSyncJob = Job<ConnectorSyncPayload, never, ConnectorSyncResult>

export async function enqueueConnectorSync(
  deps: Deps,
  userId: string,
  connectorId: string,
  idempotencyKey: string,
): Promise<ConnectorSyncJobSummary> {
  const connector = await deps.connectorsRepo.get(userId, connectorId)
  if (!connector) throw new ConnectorNotFoundError()
  const requestHash = await hashSecret(JSON.stringify({ connectorId }))
  const dedupeKey = `${userId}:${idempotencyKey}`
  const job =
    ((await latestJob(deps, 'subscription_check', dedupeKey)) as ConnectorSyncJob | null) ??
    (
      await enqueueJob<ConnectorSyncPayload>(deps, {
        kind: 'subscription_check',
        dedupeKey,
        payload: { userId, connectorId, requestHash },
        requestedByUserId: userId,
      })
    ).job
  if (job.payload.requestHash !== requestHash) throw new ConnectorSyncIdempotencyConflictError()
  if (job.status === 'queued') {
    try {
      await dispatchJob(deps, job)
    } catch {
      throw new ConnectorSyncQueueError()
    }
  }
  return toConnectorSyncJobSummary(job as ConnectorSyncJob)
}

export async function getConnectorSyncJob(
  deps: Deps,
  userId: string,
  id: string,
): Promise<ConnectorSyncJobSummary | null> {
  const job = await deps.jobsRepo.get(id)
  if (job?.kind !== 'subscription_check') return null
  const sync = job as ConnectorSyncJob
  return sync.payload.userId === userId && sync.payload.connectorId ? toConnectorSyncJobSummary(sync) : null
}

export async function runConnectorSyncJob(deps: Deps, env: Env, job: Job): Promise<JobOutcome> {
  const { userId, connectorId } = (job as ConnectorSyncJob).payload
  const connector = await deps.connectorsRepo.get(userId, connectorId)
  const tell = (payload: NotificationPayload) =>
    notify(deps, {
      event: 'list-sync-finished',
      requesterId: userId,
      onceKey: `list-sync-finished:${job.id}`,
      payload: { title: connector ? connectorName(connector) : undefined, ...payload },
    })
  try {
    const result = await syncConnector(deps, env, userId, connectorId, 'manual')
    if (result.capability === 'library.import' && (result.remaining ?? 0) > 0) {
      return { status: 'queued', progress: result }
    }
    await tell({
      sync:
        result.capability === 'library.import'
          ? { added: result.imported, requested: result.requested ?? 0 }
          : { added: result.tracks, requested: 0 },
    })
    return { status: 'succeeded', result }
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
    const failed = await deps.connectorsRepo.get(userId, connectorId)
    await tell({ reason: failed?.lastError ?? 'Connector synchronization failed.' })
    console.warn(
      JSON.stringify({
        event: 'connector.sync.failed',
        jobId: job.id,
        connectorId,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      }),
    )
    return { status: 'failed', error: 'Connector synchronization failed.' }
  }
}

export async function syncEnabledConnectors(deps: Deps, env: Env): Promise<void> {
  const connectors = await deps.connectorsRepo.listEnabled()
  for (const connector of connectors) {
    try {
      await syncConnector(deps, env, connector.userId, connector.id, 'scheduled')
    } catch (error) {
      if (error instanceof MetadataBusyError) throw error
      console.error(
        JSON.stringify({
          event: 'connector.sync.failed',
          connectorId: connector.id,
          kind: connector.kind,
          message: error instanceof Error ? error.message : 'Connector sync failed.',
        }),
      )
    }
  }
}

export async function listConnectorPlaylists(
  deps: Deps,
  userId: string,
  connectorId: string,
  window: PageWindow,
): Promise<PageOf<MusicCollectionSummary>> {
  const connector = await deps.connectorsRepo.get(userId, connectorId)
  if (!connector) return { items: [], total: 0 }
  const chosen = new Map(
    (await deps.subscriptionsRepo.listForConnector(connectorId)).flatMap((subscription) =>
      subscription.source === 'playlist' ? [[playlistExternalId(subscription.sourceKey), subscription]] : [],
    ),
  )
  const page = connector.playlists.slice(window.offset, window.offset + window.limit)
  return {
    items: page.map((playlist) => toPlaylistSummary(connector, playlist, chosen.get(playlist.externalId))),
    total: connector.playlists.length,
  }
}

function toPlaylistSummary(
  connector: ConnectorRecord,
  playlist: ConnectorRecord['playlists'][number],
  subscription: SubscriptionRecord | undefined,
): MusicCollectionSummary {
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())
  const listedAt = connector.lastSyncedAt ?? connector.createdAt
  return {
    id: playlist.id,
    kind: 'playlist',
    provider: connector.kind,
    externalId: playlist.externalId,
    title: playlist.title,
    description: playlist.description,
    coverUrl: playlist.coverUrl,
    ownerName: playlist.ownerName,
    trackCount: playlist.trackCount,
    libraryAddedAt: subscription ? iso(subscription.createdAt) : null,
    remoteUpdatedAt: iso(playlist.remoteUpdatedAt),
    lastSyncedAt: subscription ? iso(subscription.checkedAt) : null,
    createdAt: subscription ? new Date(subscription.createdAt).toISOString() : listedAt,
    updatedAt: subscription ? new Date(subscription.updatedAt).toISOString() : listedAt,
  }
}

export async function saveConnectorPlaylistSelection(
  deps: Deps,
  userId: string,
  connectorId: string,
  selectedPlaylistIds: string[],
): Promise<{ selectedPlaylistIds: string[]; syncJob: ConnectorSyncJobSummary }> {
  const laneKey = `playlist-selection:${userId}:${connectorId}`
  const owner = crypto.randomUUID()
  const now = Date.now()
  if (!(await deps.leases.acquire(laneKey, owner, now, now + 60_000))) {
    throw new ResourceConflictError('The playlist selection is already being updated.')
  }
  try {
    return await replaceConnectorPlaylistSelection(deps, userId, connectorId, selectedPlaylistIds)
  } finally {
    await deps.leases.release(laneKey, owner, Date.now())
  }
}

async function replaceConnectorPlaylistSelection(
  deps: Deps,
  userId: string,
  connectorId: string,
  selectedPlaylistIds: string[],
) {
  const connector = await deps.connectorsRepo.get(userId, connectorId)
  if (!connector || FILM_CONNECTORS.has(connector.kind) || !deps.musicProfileSources.has(connector.kind)) {
    throw new ResourceNotFoundError('Music connector was not found.')
  }
  const knownIds = new Set(connector.playlists.map((item) => item.id))
  if (selectedPlaylistIds.some((id) => !knownIds.has(id)))
    throw new ResourceNotFoundError('Connector playlist was not found.')

  const uniqueIds = [...new Set(selectedPlaylistIds)].sort()
  const selectionIds = JSON.stringify(uniqueIds)
  let revision = connector.settings.playlistSelectionRevision
  if (!revision || connector.settings.playlistSelectionIds !== selectionIds) {
    revision = crypto.randomUUID()
    const updated = await deps.connectorsRepo.updateState(
      userId,
      connectorId,
      { settings: { ...connector.settings, playlistSelectionRevision: revision, playlistSelectionIds: selectionIds } },
      connector.updatedAt,
    )
    if (!updated) throw new ResourceConflictError('The connector changed while its playlist selection was being saved.')
  }
  await choosePlaylists(deps, connector, new Set(uniqueIds))
  const syncJob = await enqueueConnectorSync(deps, userId, connectorId, `playlist-selection:${revision}`)
  return { selectedPlaylistIds: uniqueIds, syncJob }
}

export async function getConnectorPlaylistSelection(deps: Deps, userId: string, connectorId: string) {
  const connector = await deps.connectorsRepo.get(userId, connectorId)
  if (!connector || FILM_CONNECTORS.has(connector.kind) || !deps.musicProfileSources.has(connector.kind))
    throw new ResourceNotFoundError('Music connector was not found.')
  return {
    selectedPlaylistIds: (await deps.subscriptionsRepo.listForConnector(connectorId))
      .filter((subscription) => subscription.source === 'playlist')
      .flatMap((subscription) => {
        const externalId = playlistExternalId(subscription.sourceKey)
        const listed = connector.playlists.find((playlist) => playlist.externalId === externalId)
        return listed ? [listed.id] : []
      })
      .sort(),
  }
}

async function choosePlaylists(deps: Deps, connector: ConnectorRecord, chosen: Set<string>): Promise<void> {
  const current = new Map(
    (await deps.subscriptionsRepo.listForConnector(connector.id)).flatMap((subscription) =>
      subscription.source === 'playlist' ? [[playlistExternalId(subscription.sourceKey), subscription]] : [],
    ),
  )
  const now = Date.now()
  for (const playlist of connector.playlists) {
    const subscription = current.get(playlist.externalId)
    if (chosen.has(playlist.id) && !subscription) {
      const list = await deps.playlistsRepo.create({ ownerUserId: connector.userId, name: playlist.title, itemIds: [] })
      await givePlaylistCover(deps, list.id, playlist.coverUrl)
      await deps.subscriptionsRepo.create({
        id: generateUuidV7(now),
        userId: connector.userId,
        source: 'playlist',
        sourceKey: playlistKey(connector.kind, playlist.externalId),
        itemId: null,
        connectorId: connector.id,
        listId: list.id,
        action: 'mark',
        scope: null,
        bookFormats: null,
        title: playlist.title,
        url: null,
        frequency: null,
        newCount: 0,
        lastResult: null,
        lastError: null,
        nextCheckAt: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      })
    }
  }
  const chosenExternalIds = new Set(
    connector.playlists.filter((playlist) => chosen.has(playlist.id)).map((playlist) => playlist.externalId),
  )
  for (const [externalId, subscription] of current) {
    if (chosenExternalIds.has(externalId)) continue
    await deps.subscriptionsRepo.remove(subscription.id)
    if (subscription.listId) await deps.playlistsRepo.delete(subscription.listId)
  }
}

function toConnectorSyncJobSummary(job: ConnectorSyncJob): ConnectorSyncJobSummary {
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())
  return {
    id: job.id,
    connectorId: job.payload.connectorId,
    status: job.status === 'succeeded' ? 'completed' : job.status,
    result: job.result,
    error: job.error,
    createdAt: new Date(job.createdAt).toISOString(),
    startedAt: iso(job.startedAt),
    completedAt: iso(job.finishedAt),
  }
}

export class ConnectorNotFoundError extends Error {}
export class ConnectorPolicyUnsupportedError extends Error {}
export class ConnectorSyncIdempotencyConflictError extends Error {}
export class ConnectorSyncQueueError extends Error {}
class MusicProfileGoneError extends Error {}
const MUSIC_PROFILE_GONE = 'This profile no longer exists. Link your profile again.'

async function syncAccount(deps: Deps, env: Env, connector: ConnectorRecord): Promise<LibraryImportSyncResult> {
  const account = await accountSubscription(deps, connector)
  const outcome = await checkSubscription(deps, env, account)
  if (!outcome) throw new Error('The account could not be read.')
  return {
    capability: 'library.import',
    scanned: outcome.scanned,
    imported: outcome.added,
    saved: outcome.saved,
    watched: outcome.watched,
    unmatched: outcome.unmatched,
    pending: outcome.pending,
    remaining: outcome.remaining,
    requested: outcome.requested,
  }
}

async function syncMusicPlaylists(
  deps: Deps,
  env: Env,
  connector: ConnectorRecord,
  forceRefresh: boolean,
): Promise<MusicPlaylistSyncResult> {
  const session = musicProfileSource(deps, connector.kind)
  const profile = await session.findProfile(connector.externalAccountId)
  if (!profile.some((item) => item.externalAccountId === connector.externalAccountId)) {
    throw new MusicProfileGoneError()
  }
  const remotePlaylists = await session.listPlaylists(connector.externalAccountId)
  await deps.connectorsRepo.setPlaylists(
    connector.id,
    remotePlaylists.map((remote) => ({
      id: connector.playlists.find((known) => known.externalId === remote.externalId)?.id ?? crypto.randomUUID(),
      externalId: remote.externalId,
      title: remote.title,
      description: remote.description,
      coverUrl: remote.coverUrl,
      ownerName: remote.ownerName,
      trackCount: remote.trackCount,
      remoteUpdatedAt: remote.remoteUpdatedAt ? Date.parse(remote.remoteUpdatedAt) : null,
    })),
  )
  const listed = new Map(remotePlaylists.map((remote) => [remote.externalId, remote]))
  const chosen: Array<{
    subscription: SubscriptionRecord
    title: string
    coverUrl: string | null
    tracks: MusicPlaylistTrack[]
  }> = []
  for (const subscription of await deps.subscriptionsRepo.listForConnector(connector.id)) {
    if (subscription.source !== 'playlist' || !subscription.listId) continue
    const remote = listed.get(playlistExternalId(subscription.sourceKey))
    if (!remote) {
      await deps.subscriptionsRepo.remove(subscription.id)
      await deps.playlistsRepo.delete(subscription.listId)
      continue
    }
    chosen.push({
      subscription,
      title: remote.title,
      coverUrl: remote.coverUrl,
      tracks: await session.listTracks(remote.externalId),
    })
  }
  const songs = await withAlbums(
    deps,
    connector.kind,
    session,
    chosen.flatMap((item) => item.tracks),
    forceRefresh,
  )
  let offset = 0
  for (const { subscription, title, coverUrl, tracks } of chosen) {
    const listId = subscription.listId as string
    const itemIds = await deps.songsRepo.record(songs.slice(offset, offset + tracks.length))
    offset += tracks.length
    const current = (await deps.playlistsRepo.songs(listId)).map((entry) => entry.song.id)
    if (current.join() !== itemIds.join()) await deps.playlistsRepo.replace(listId, itemIds)
    await givePlaylistCover(deps, listId, coverUrl)
    if (subscription.title !== title) {
      await deps.playlistsRepo.rename(listId, title)
      await deps.subscriptionsRepo.update(subscription.id, { title }, Date.now())
    }
  }
  await refreshMusicSourceAvailability(deps, env, connector.kind)
  for (const { subscription } of chosen) await checkSubscription(deps, env, subscription)
  return {
    capability: 'music.playlists.read',
    playlists: remotePlaylists.length,
    selectedPlaylists: chosen.length,
    tracks: songs.length,
  }
}

function musicProfileSource(deps: Deps, kind: string): MusicProfileSource {
  const source = deps.musicProfileSources.get(kind)
  if (!source) throw new Error(`Unsupported music platform: ${kind}.`)
  return source
}

async function withAlbums(
  deps: Deps,
  platform: string,
  session: MusicProfileSource,
  tracks: MusicPlaylistTrack[],
  force: boolean,
): Promise<SongInput[]> {
  const albumIds = [...new Set(tracks.flatMap((track) => (track.release ? [track.release.externalId] : [])))]
  if (albumIds.length === 0) return tracks.map((track) => songInput(track))
  const since = force ? Date.now() : Date.now() - MUSIC_RELEASE_METADATA_TTL_MS
  const albums = new Map<string, MusicRelease & { refreshed: boolean }>()
  for (const album of await deps.songsRepo.listFreshAlbums(platform, albumIds, since)) {
    albums.set(album.externalId, {
      externalId: album.externalId,
      title: album.title,
      artists: album.artists,
      releaseDate: album.releaseDate,
      coverUrl: album.coverUrl,
      refreshed: false,
    })
  }
  const missingIds = albumIds.filter((id) => !albums.has(id))
  for (const album of await session.getReleases(missingIds)) albums.set(album.externalId, { ...album, refreshed: true })
  const unresolvedIds = missingIds.filter((id) => !albums.has(id))
  if (unresolvedIds.length > 0) {
    throw new Error(`${platform} did not return release metadata for ${unresolvedIds.join(', ')}.`)
  }
  return tracks.map((track) => {
    const input = songInput(track)
    const album = track.release ? albums.get(track.release.externalId) : undefined
    if (!album || !input.album) return input
    return {
      ...input,
      coverUrl: album.coverUrl ?? input.coverUrl,
      album: {
        ...input.album,
        title: album.title,
        artists: album.artists,
        releaseDate: album.releaseDate,
        coverUrl: album.coverUrl,
        refreshed: album.refreshed,
      },
    }
  })
}

export function toConnectorSummary(
  deps: Deps,
  record: ConnectorRecord,
  imported: ConnectorSummary['imported'] = null,
  account: SubscriptionRecord | null = null,
): ConnectorSummary {
  const definition =
    record.kind === 'douban' || record.kind === 'trakt'
      ? CONNECTOR_DEFINITIONS[record.kind]
      : musicConnectorDefinition(deps, record.kind)
  return {
    id: record.id,
    kind: record.kind,
    displayName: record.displayName,
    avatarUrl: record.avatarUrl,
    externalAccountId: record.externalAccountId,
    authModes: [...definition.authModes],
    capabilities: [...definition.capabilities],
    status: record.status,
    enabled: record.enabled,
    lastSyncedAt: record.lastSyncedAt,
    lastError: record.lastError,
    lastResult: record.lastResult,
    requestPolicy: connectorPolicy(record, account),
    imported,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function normalizeDoubanProfileId(value: string): string {
  const trimmed = value.trim()
  const match = trimmed.match(/douban\.com\/people\/([^/?#]+)/)
  return decodeURIComponent(match?.[1] ?? trimmed)
}

function connectorName(connector: Pick<ConnectorRecord, 'kind' | 'displayName'>): string {
  const service = connector.kind.charAt(0).toUpperCase() + connector.kind.slice(1)
  return connector.displayName ? `${service} · ${connector.displayName}` : service
}
