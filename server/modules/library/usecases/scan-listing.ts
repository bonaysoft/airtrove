import type { StorageChange, StorageConfig, StorageGateway, StoredFilePage } from '@server/modules/storage'
import type { LibraryCatalog, ScanIndexEntry } from '../ports'

interface Delta {
  from: string
  to: string
  upserts: ScanIndexEntry[]
  after: string
}

export interface ListingState {
  cursor: string | null
  checkpoint?: string
  delta?: Delta
}

export interface ScanListing {
  page: StoredFilePage
  reconcile: boolean
  publish?: () => Promise<void>
}

function changedEntries(entries: ScanIndexEntry[], changes: StorageChange[]) {
  const known = new Map(entries.map((entry) => [entry.id, entry]))
  const paths = new Map(entries.map((entry) => [entry.path, entry.id]))
  if (paths.size !== entries.length || known.size !== entries.length) return null
  const upserts = new Map<string, ScanIndexEntry>()
  for (const change of changes) {
    const previous = known.get(change.id)
    if (change.removed) {
      if (previous || upserts.has(change.id)) return null
      continue
    }
    const parent = known.get(change.parentId)
    if (!parent) {
      if (change.inScope || previous || upserts.has(change.id)) return null
      continue
    }
    if (parent.file || change.folder || !change.file || change.name.includes('/') || upserts.has(change.id)) return null
    const path = parent.path ? `${parent.path}/${change.name}` : change.name
    if (previous && (!previous.file || previous.path !== path)) return null
    if (paths.has(path) && paths.get(path) !== change.id) return null
    paths.set(path, change.id)
    upserts.set(change.id, { id: change.id, path, file: { ...change.file, key: path, objectId: change.id } })
    if (upserts.size > 200) return null
  }
  return [...upserts.values()]
}

async function resolveChanges(
  index: NonNullable<LibraryCatalog['scanIndex']>,
  storageId: string,
  scope: string,
  checkpoint: string,
  changes: StorageChange[],
) {
  if (!changes.length) return []
  const ids = changes.flatMap((change) => (change.removed ? [change.id] : [change.id, change.parentId]))
  const known = await index.read(storageId, scope, { ids })
  if (known?.checkpoint !== checkpoint) throw new Error('Storage scan checkpoint changed.')
  const upserts = changedEntries(known.entries, changes)
  if (!upserts?.length) return upserts
  const byPath = new Map(upserts.map((entry) => [entry.path, entry.id]))
  const existing = await index.read(storageId, scope, { paths: [...byPath.keys()] })
  if (existing?.checkpoint !== checkpoint) throw new Error('Storage scan checkpoint changed.')
  if (existing.entries.some((entry) => byPath.get(entry.path) !== entry.id)) return null
  return upserts
}

export async function scanListing(
  gateway: StorageGateway,
  config: StorageConfig,
  index: LibraryCatalog['scanIndex'],
  input: { storageId: string; scanId: string; scope: string; root: string; full: boolean },
  state: ListingState,
): Promise<ScanListing> {
  const { storageId, scanId, scope, root, full } = input
  const list = () =>
    gateway.listFiles(config, {
      path: root,
      cursor: state.cursor,
      ...(state.checkpoint && { checkpoint: state.checkpoint }),
    })
  if (!index || !gateway.startChanges || !gateway.readChanges) return { page: await list(), reconcile: true }
  if (!full && !state.cursor) {
    const snapshot = await index.read(storageId, scope, { after: state.delta?.after ?? '', limit: 501 })
    if (state.delta && state.delta.from !== snapshot?.checkpoint) throw new Error('Storage scan checkpoint changed.')
    if (snapshot) {
      if (!state.delta) {
        const changes = await gateway.readChanges(config, root, snapshot.checkpoint)
        if (changes) {
          const upserts = await resolveChanges(index, storageId, scope, snapshot.checkpoint, changes.changes)
          if (upserts) state.delta = { from: snapshot.checkpoint, to: changes.checkpoint, upserts, after: '' }
        }
      }
      if (state.delta) {
        const delta = state.delta
        const replaced = new Set(delta.upserts.map((entry) => entry.id))
        const files = snapshot.entries
          .slice(0, 500)
          .flatMap((entry) => (entry.file && !replaced.has(entry.id) ? [entry.file] : []))
        if (!delta.after) for (const entry of delta.upserts) if (entry.file) files.push(entry.file)
        if (snapshot.entries.length > 500) delta.after = snapshot.entries[499]!.path
        else delete state.delta
        return {
          page: { files, cursor: null },
          reconcile: false,
          publish: () => index.advance(storageId, scope, delta.from, delta.to, delta.upserts, []),
        }
      }
    }
  }
  if (!state.cursor) {
    state.checkpoint = await gateway.startChanges(config, root)
    await index.invalidate(storageId)
  }
  const page = await list()
  const checkpoint = state.checkpoint
  if (!checkpoint) return { page, reconcile: true }
  const entries: ScanIndexEntry[] = [...(page.folders ?? [])]
  for (const file of page.files) {
    if (!file.objectId) throw new Error('Storage scan file has no identifier.')
    entries.push({ id: file.objectId, path: file.key, file })
  }
  const dropped = await index.stage(storageId, scanId, entries)
  if (dropped.length)
    console.warn(JSON.stringify({ event: 'storage_scan.duplicate_paths', storageId, scanId, dropped }))
  const droppedIds = new Set(dropped.map(({ droppedId }) => droppedId))
  const files = new Map<string, StoredFilePage['files'][number]>()
  for (const { id, path, file } of entries) if (file && !droppedIds.has(id)) files.set(path, file)
  return {
    page: { ...page, files: [...files.values()] },
    reconcile: true,
    publish: () => index.commit(storageId, scanId, scope, checkpoint),
  }
}
