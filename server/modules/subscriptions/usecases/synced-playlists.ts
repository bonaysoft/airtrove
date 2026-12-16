import type { ConnectorPlaylist } from '@shared/types/subscriptions'
import type { ConnectorRecord, SubscriptionRecord } from '../ports'
import type { Deps } from './deps'

export async function moveSongFollows(
  deps: Pick<Deps, 'subscriptionsRepo'>,
  merged: { fromItemId: string; toItemId: string },
): Promise<void> {
  await deps.subscriptionsRepo.moveItem(merged.fromItemId, merged.toItemId, Date.now())
}

export interface SyncedPlaylist extends ConnectorPlaylist {
  subscription: SubscriptionRecord
  provider: string
}

export function playlistKey(service: string, externalId: string): string {
  return `${service}:${externalId}`
}

export function playlistExternalId(sourceKey: string): string {
  return sourceKey.slice(sourceKey.indexOf(':') + 1)
}

export function syncedPlaylist(
  subscription: SubscriptionRecord,
  connector: ConnectorRecord | undefined,
): SyncedPlaylist {
  const externalId = playlistExternalId(subscription.sourceKey)
  const listed = connector?.playlists.find((playlist) => playlist.externalId === externalId)
  return {
    id: listed?.id ?? subscription.id,
    externalId,
    title: listed?.title ?? subscription.title ?? externalId,
    description: listed?.description ?? null,
    coverUrl: listed?.coverUrl ?? null,
    ownerName: listed?.ownerName ?? null,
    trackCount: listed?.trackCount ?? 0,
    remoteUpdatedAt: listed?.remoteUpdatedAt ?? null,
    subscription,
    provider: connector?.kind ?? subscription.sourceKey.slice(0, subscription.sourceKey.indexOf(':')),
  }
}

export async function listSyncedPlaylists(deps: Deps, userId: string): Promise<SyncedPlaylist[]> {
  const [subscriptions, connectors] = await Promise.all([
    deps.subscriptionsRepo.listForUser(userId, ['playlist']),
    deps.connectorsRepo.list(userId),
  ])
  const byId = new Map(connectors.map((connector) => [connector.id, connector]))
  return subscriptions.map((subscription) =>
    syncedPlaylist(subscription, subscription.connectorId ? byId.get(subscription.connectorId) : undefined),
  )
}

export async function syncedPlaylistOfList(deps: Deps, userId: string, listId: string): Promise<SyncedPlaylist | null> {
  const subscription = await deps.subscriptionsRepo.findByList(listId)
  if (!subscription || subscription.userId !== userId || subscription.source !== 'playlist') return null
  const connector = subscription.connectorId ? await deps.connectorsRepo.get(userId, subscription.connectorId) : null
  return syncedPlaylist(subscription, connector ?? undefined)
}

export async function removeSyncedPlaylist(deps: Deps, listId: string): Promise<void> {
  const subscription = await deps.subscriptionsRepo.findByList(listId)
  if (subscription) await deps.subscriptionsRepo.remove(subscription.id)
}
