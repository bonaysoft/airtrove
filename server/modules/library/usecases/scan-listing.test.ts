import type { StorageChange, StorageConfig, StorageGateway } from '@server/modules/storage'
import { describe, expect, it, vi } from 'vitest'
import type { ScanIndexDuplicate, ScanIndexEntry, ScanIndexQuery } from '../ports'
import { type ListingState, scanListing } from './scan-listing'

const file = { key: 'Movies/A', name: 'A', sizeBytes: 12, objectId: 'a' }
const root = { id: 'root', path: 'Movies' }
const original = { id: 'a', path: file.key, file }
const added = {
  id: 'b',
  removed: false,
  parentId: 'root',
  name: 'B',
  folder: false,
  file: { ...file, name: 'B', objectId: 'b' },
} as const
function example(changes: StorageChange[] | null, entries: ScanIndexEntry[] = [root, original]) {
  const index = {
    read: vi.fn(async (_storage: string, _scope: string, query?: ScanIndexQuery) => ({
      checkpoint: 'old',
      entries: !query
        ? entries
        : 'ids' in query
          ? entries.filter((x) => query.ids.includes(x.id))
          : 'paths' in query
            ? entries.filter((x) => query.paths.includes(x.path))
            : entries
                .filter((x) => x.path > query.after)
                .sort((a, b) => (a.path < b.path ? -1 : 1))
                .slice(0, query.limit),
    })),
    advance: vi.fn(),
    stage: vi.fn(async (): Promise<ScanIndexDuplicate[]> => []),
    invalidate: vi.fn(),
    commit: vi.fn(),
  }
  const gateway = {
    listFiles: vi.fn(async () => ({ files: [file], folders: [root], cursor: null })),
    startChanges: vi.fn(async () => 'start'),
    readChanges: vi.fn(async () => (changes ? { checkpoint: 'new', changes } : null)),
  }
  const state: ListingState = { cursor: null }
  const run = (full = false) =>
    scanListing(
      gateway as unknown as StorageGateway,
      {} as StorageConfig,
      index,
      { root: 'Movies', storageId: 's', scanId: 'job', scope: 'scope', full },
      state,
    )
  return { index, gateway, state, run }
}
describe('storage change feed', () => {
  it('applies only changes below the media root and publishes after filing [spec: library/scan-changes]', async () => {
    const { index, gateway, run } = example([
      added,
      { ...added, id: 'else', parentId: 'elsewhere' },
      { id: 'unknown', removed: true },
    ])
    const result = await run()
    expect(result.page.files.map((f) => f.key)).toEqual(['Movies/A', 'Movies/B'])
    expect(result.reconcile).toBe(false)
    expect(gateway.listFiles).not.toHaveBeenCalled()
    expect(index.advance).not.toHaveBeenCalled()
    await result.publish?.()
    expect(index.advance).toHaveBeenCalledWith(
      's',
      'scope',
      'old',
      'new',
      [expect.objectContaining({ path: 'Movies/B' })],
      [],
    )
  })
  it.each(
    [
      null,
      [{ id: 'a', removed: true }],
      [{ ...added, id: 'a', parentId: 'other' }],
      [{ ...added, folder: true }],
      [{ ...added, id: 'a' }],
      [{ ...added, name: 'A' }],
      [added, added],
      [added, { id: 'b', removed: true }],
      Array.from({ length: 201 }, (_, i) => ({ ...added, id: String(i), name: String(i) })),
    ].map((changes) => ({ changes })),
  )('checks the listing on ambiguous or large changes %#', async ({ changes }) => {
    const { index, gateway, run } = example(changes as StorageChange[] | null)
    const result = await run()
    expect(result.reconcile).toBe(true)
    expect(gateway.startChanges.mock.invocationCallOrder[0]).toBeLessThan(
      gateway.listFiles.mock.invocationCallOrder[0]!,
    )
    expect(index.stage).toHaveBeenCalledWith('s', 'job', [root, original])
    await result.publish?.()
    expect(index.commit).toHaveBeenCalledWith('s', 'job', 'scope', 'start')
  })
  it('resumes a bounded local batch without fetching changes twice', async () => {
    const { run, state, gateway } = example(
      [],
      [
        { ...root, path: '' },
        ...Array.from({ length: 501 }, (_, i) => ({
          id: String(i),
          path: String(i),
          file: { ...file, key: String(i) },
        })),
      ],
    )
    const first = await run()
    expect(first.page.files).toHaveLength(500)
    expect(state.delta?.after).toBeTruthy()
    expect((await run()).page.files).toHaveLength(1)
    expect(gateway.readChanges).toHaveBeenCalledTimes(1)
    expect(state.delta).toBeUndefined()
  })
  it('rejects stale continuations and missing identities', async () => {
    const { run, state, gateway } = example([])
    state.delta = { from: 'stale', to: 'new', after: 'abc', upserts: [] }
    await expect(run()).rejects.toThrow('checkpoint changed')
    delete state.delta
    gateway.listFiles.mockResolvedValueOnce({ files: [{ ...file, objectId: '' }], folders: [root], cursor: null })
    await expect(run(true)).rejects.toThrow('identifier')
  })
  it('logs duplicate files and passes only the winning file to reconciliation', async () => {
    const { run, gateway, index } = example(null)
    const twin = { ...file, objectId: 'twin' }
    gateway.listFiles.mockResolvedValueOnce({ files: [twin, file, file], folders: [root], cursor: null })
    const duplicate = { droppedId: 'twin', keptId: file.objectId, path: file.key }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      index.stage.mockResolvedValueOnce([duplicate])
      const listing = await run(true)
      expect(listing.reconcile).toBe(true)
      expect(listing.page.files).toEqual([file])
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'storage_scan.duplicate_paths', storageId: 's', scanId: 'job', dropped: [duplicate] }),
      )
    } finally {
      warn.mockRestore()
    }
  })
  it('rebuilds an empty snapshot and accepts a legacy continuation', async () => {
    const { run, state, index, gateway } = example(null, [])
    gateway.listFiles.mockResolvedValueOnce({ files: [], folders: [], cursor: null })
    await run()
    expect(index.stage).toHaveBeenCalledWith('s', 'job', [])
    delete state.checkpoint
    state.cursor = 'old-page'
    expect((await run()).reconcile).toBe(true)
    expect(index.stage).toHaveBeenCalledTimes(1)
  })
})
