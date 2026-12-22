import type {
  ConnectorRecord,
  ConnectorsRepo,
  DueSubscriptionRecord,
  FilmMatchCorrectionRecord,
  HandledSubscriptionItem,
  SubscriptionItemRecord,
  SubscriptionRecord,
  SubscriptionsRepo,
} from './ports'

export interface MemorySubscriptionsRepo extends SubscriptionsRepo {
  rows: SubscriptionRecord[]
  handled: Map<string, Map<string, SubscriptionItemRecord>>
  corrections: FilmMatchCorrectionRecord[]
}

export function subscriptionRecord(
  input: Pick<SubscriptionRecord, 'userId' | 'source' | 'sourceKey'> & Partial<SubscriptionRecord>,
): SubscriptionRecord {
  return {
    id: crypto.randomUUID(),
    itemId: null,
    connectorId: null,
    listId: null,
    action: 'notify',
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
    createdAt: 0,
    updatedAt: 0,
    ...input,
  }
}

export function createMemorySubscriptionsRepo(admins: ReadonlySet<string> = new Set()): MemorySubscriptionsRepo {
  const rows: SubscriptionRecord[] = []
  const handled = new Map<string, Map<string, SubscriptionItemRecord>>()
  const corrections: FilmMatchCorrectionRecord[] = []
  const copy = (record: SubscriptionRecord): SubscriptionRecord => ({ ...record })
  return {
    rows,
    handled,
    corrections,
    async listForUser(userId, sources) {
      return rows
        .filter((row) => row.userId === userId && (!sources?.length || sources.includes(row.source)))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(copy)
    },
    async pageForUser(userId, sources, window) {
      const owned = rows
        .filter((row) => row.userId === userId && sources.includes(row.source))
        .sort((a, b) => b.createdAt - a.createdAt)
      return { items: owned.slice(window.offset, window.offset + window.limit).map(copy), total: owned.length }
    },
    async get(id) {
      const found = rows.find((row) => row.id === id)
      return found ? copy(found) : null
    },
    async find(userId, source, sourceKey) {
      const found = rows.find((row) => row.userId === userId && row.source === source && row.sourceKey === sourceKey)
      return found ? copy(found) : null
    },
    async listLive(source, limit) {
      return rows
        .filter((row) => row.source === source)
        .slice(0, limit)
        .map(copy)
    },
    async findByList(listId) {
      const found = rows.find((row) => row.listId === listId)
      return found ? copy(found) : null
    },
    async listForConnector(connectorId) {
      return rows.filter((row) => row.connectorId === connectorId).map(copy)
    },
    async keptItems(itemIds) {
      return new Set(
        itemIds.filter((itemId) =>
          rows.some((row) => row.itemId === itemId || handled.get(row.id)?.has(itemId) === true),
        ),
      )
    },
    async subscribe(record) {
      const current = rows.find(
        (row) => row.userId === record.userId && row.source === record.source && row.sourceKey === record.sourceKey,
      )
      if (!current) {
        rows.push(copy(record))
        return copy(record)
      }
      Object.assign(current, {
        action: record.action,
        scope: record.scope,
        bookFormats: record.bookFormats,
        itemId: record.itemId ?? current.itemId,
        nextCheckAt: record.nextCheckAt,
        updatedAt: record.updatedAt,
      })
      return copy(current)
    },
    async create(record) {
      if (
        rows.some(
          (row) => row.userId === record.userId && row.source === record.source && row.sourceKey === record.sourceKey,
        )
      )
        return null
      rows.push(copy(record))
      return copy(record)
    },
    async update(id, patch, now) {
      const current = rows.find((row) => row.id === id)
      if (!current) return null
      Object.assign(current, patch, { updatedAt: now })
      return copy(current)
    },
    async remove(id) {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) return null
      const [removed] = rows.splice(index, 1)
      handled.delete(id)
      return removed ? copy(removed) : null
    },
    async markSeen(id) {
      const current = rows.find((row) => row.id === id)
      if (current) current.newCount = 0
    },
    async listDue(now, limit, sources) {
      return rows
        .filter((row) => sources.includes(row.source) && row.nextCheckAt !== null && row.nextCheckAt <= now)
        .sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0))
        .slice(0, limit)
        .map((row): DueSubscriptionRecord => ({ ...copy(row), memberIsAdmin: admins.has(row.userId) }))
    },
    async recordCheck(id, check) {
      const current = rows.find((row) => row.id === id)
      if (!current) return
      current.newCount += check.added
      current.checkedAt = check.checkedAt
      current.nextCheckAt = check.nextCheckAt
      if (check.result !== undefined) current.lastResult = check.result
      if (check.error !== undefined) current.lastError = check.error
    },
    async items(subscriptionId) {
      return new Map(handled.get(subscriptionId) ?? [])
    },
    async recordItems(subscriptionId, items, now) {
      const known = handled.get(subscriptionId) ?? new Map<string, SubscriptionItemRecord>()
      for (const item of items) {
        known.set(item.itemId, {
          itemId: item.itemId,
          state: item.state,
          firstSeenAt: known.get(item.itemId)?.firstSeenAt ?? now,
        })
      }
      handled.set(subscriptionId, known)
    },
    async moveItem(fromItemId, toItemId, now) {
      for (const row of rows) if (row.itemId === fromItemId) Object.assign(row, { itemId: toItemId, updatedAt: now })
      for (const known of handled.values()) {
        const moved = known.get(fromItemId)
        if (!moved) continue
        known.delete(fromItemId)
        if (!known.has(toItemId)) known.set(toItemId, { ...moved, itemId: toItemId })
      }
    },
    async forgetItemsExcept(subscriptionId, itemIds) {
      const keep = new Set(itemIds)
      const known = handled.get(subscriptionId)
      if (!known) return
      for (const id of [...known.keys()]) if (!keep.has(id)) known.delete(id)
    },
    async filmMatchCorrections(source) {
      return corrections.filter((row) => row.source === source).map((row) => ({ ...row }))
    },
    async filmMatchCorrectionsForMediaKeys(mediaKeys) {
      const keys = new Set(mediaKeys)
      return corrections.filter((row) => row.mediaKey !== null && keys.has(row.mediaKey)).map((row) => ({ ...row }))
    },
    async saveFilmMatchCorrection(input, now) {
      const existing = corrections.find((row) => row.source === input.source && row.sourceId === input.sourceId)
      if (existing) {
        Object.assign(existing, {
          mediaKey: input.mediaKey,
          correctedBy: input.correctedBy,
          updatedAt: now,
        })
        return { ...existing }
      }
      const record: FilmMatchCorrectionRecord = {
        id: crypto.randomUUID(),
        source: input.source,
        sourceId: input.sourceId,
        mediaKey: input.mediaKey,
        correctedBy: input.correctedBy,
        createdAt: now,
        updatedAt: now,
      }
      corrections.push(record)
      return { ...record }
    },
    async handledItems(itemIds) {
      const wanted = new Set(itemIds)
      const found: HandledSubscriptionItem[] = []
      for (const row of rows) {
        const known = handled.get(row.id)
        if (!known) continue
        for (const item of known.values()) {
          if (!wanted.has(item.itemId)) continue
          found.push({
            subscriptionId: row.id,
            userId: row.userId,
            source: row.source,
            sourceKey: row.sourceKey,
            itemId: item.itemId,
            state: item.state,
            firstSeenAt: item.firstSeenAt,
          })
        }
      }
      return found
    },
    async forgetItem(subscriptionId, itemId) {
      handled.get(subscriptionId)?.delete(itemId)
    },
    async moveHandledItem(subscriptionId, fromItemId, toItemId, state) {
      const known = handled.get(subscriptionId)
      const moved = known?.get(fromItemId)
      if (!known || !moved) return
      known.delete(fromItemId)
      if (!known.has(toItemId)) known.set(toItemId, { ...moved, itemId: toItemId, state })
    },
  }
}

export interface MemoryConnectorsRepo extends ConnectorsRepo {
  rows: Map<string, ConnectorRecord>
}

export function connectorRecord(
  input: Pick<ConnectorRecord, 'userId' | 'kind'> & Partial<ConnectorRecord>,
): ConnectorRecord {
  return {
    id: crypto.randomUUID(),
    externalAccountId: 'account',
    displayName: 'Account',
    avatarUrl: null,
    settings: {},
    credentialsEncrypted: null,
    status: 'connected',
    enabled: true,
    lastSyncedAt: null,
    lastError: null,
    lastResult: null,
    playlists: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...input,
  }
}

export function createMemoryConnectorsRepo(seed: readonly ConnectorRecord[] = []): MemoryConnectorsRepo {
  const rows = new Map(seed.map((row) => [row.id, { ...row }]))
  const copy = (row: ConnectorRecord): ConnectorRecord => ({ ...row, playlists: [...row.playlists] })
  let tick = 0
  const stamp = () => new Date(Date.parse('2026-01-01T00:00:00.000Z') + ++tick).toISOString()
  const owned = (userId: string, id: string) => {
    const row = rows.get(id)
    return row && row.userId === userId ? row : undefined
  }
  return {
    rows,
    async list(userId) {
      return [...rows.values()].filter((row) => row.userId === userId).map(copy)
    },
    async get(userId, id) {
      const row = owned(userId, id)
      return row ? copy(row) : null
    },
    async findByKind(userId, kind) {
      const row = [...rows.values()].find((item) => item.userId === userId && item.kind === kind)
      return row ? copy(row) : null
    },
    async listEnabled() {
      return [...rows.values()].filter((row) => row.enabled).map(copy)
    },
    async save(userId, kind, input) {
      const current = [...rows.values()].find((item) => item.userId === userId && item.kind === kind)
      const now = stamp()
      const row: ConnectorRecord = current
        ? { ...current, ...input, lastError: null, updatedAt: now }
        : connectorRecord({ ...input, userId, kind, createdAt: now, updatedAt: now })
      rows.set(row.id, row)
      return copy(row)
    },
    async updateState(userId, id, input, expectedUpdatedAt) {
      const row = owned(userId, id)
      if (!row || (expectedUpdatedAt && row.updatedAt !== expectedUpdatedAt)) return null
      Object.assign(row, Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)), {
        updatedAt: stamp(),
      })
      return copy(row)
    },
    async delete(userId, id, expectedUpdatedAt) {
      const row = owned(userId, id)
      if (!row || row.updatedAt !== expectedUpdatedAt) return false
      return rows.delete(id)
    },
    async markSynced(id, result, error) {
      const row = rows.get(id)
      if (!row) return
      if (result) Object.assign(row, { lastSyncedAt: stamp(), lastResult: result, status: 'connected' })
      else row.status = 'error'
      row.lastError = error
    },
    async updateCredentials(id, credentialsEncrypted) {
      const row = rows.get(id)
      if (row) row.credentialsEncrypted = credentialsEncrypted
    },
    async setPlaylists(id, playlists) {
      const row = rows.get(id)
      if (row) row.playlists = [...playlists]
    },
  }
}
