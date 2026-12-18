import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../../ports'
import { type DriveClient, type DriveEntry, DriveError, type DriveTree } from './client'
import { checkPage, driveContext, entries, findFile, folderId, listFolderPage, named, splitKey } from './tree'

const file = { id: 'file', name: 'Film 录影.mkv', sizeBytes: 5, folder: false, revision: 'v2' }
const folder = { id: 'dir', name: 'My Movies', sizeBytes: 0, folder: true }

function drive(items: DriveEntry[] = []): DriveClient {
  return {
    rootId: 'root',
    list: vi.fn(async () => ({ items, next: null })),
    createFolder: vi.fn(),
    rename: vi.fn(),
    download: vi.fn(),
    openShare: vi.fn(),
  }
}

it('passes the configured account and gives streams a longer deadline without replacing cancellation', async () => {
  const session = { accessToken: vi.fn(), invalidate: vi.fn() }
  const config: StorageConfig = {
    kind: 'quark',
    endpoint: '',
    region: 'auto',
    prefix: null,
    bucket: 'drive',
    options: { forcePathStyle: true },
    credentials: { driveSession: 'cookie' },
    session,
  }
  const request = vi.fn(async () => new Response())
  const context = driveContext(config, request)
  expect(context).toMatchObject({ credential: 'cookie', session, bucket: 'drive' })
  expect(driveContext({ ...config, credentials: {} }, request).credential).toBe('')
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    const url = 'https://drive.test'
    await context.fetch(url)
    expect(timeout).toHaveBeenCalledWith(25_000)
    expect(request).toHaveBeenCalledWith(url, { redirect: 'manual', signal: timeout.mock.results[0].value })
    const body = new ReadableStream<Uint8Array>()
    await context.fetch(url, { body, method: 'POST' })
    expect(timeout).toHaveBeenLastCalledWith(180_000)
    expect(request).toHaveBeenLastCalledWith(url, {
      method: 'POST',
      body,
      redirect: 'manual',
      signal: timeout.mock.results[1].value,
    })
    const { signal } = new AbortController()
    await context.fetch(url, { signal, redirect: 'follow' })
    expect(request).toHaveBeenLastCalledWith(url, { signal, redirect: 'manual' })
    expect(timeout).toHaveBeenCalledTimes(2)
  } finally {
    timeout.mockRestore()
  }
})

describe('drive path resolution', () => {
  it('preserves ordinary names and rejects keys with ambiguous components before creating a folder', async () => {
    expect(splitKey('/My Movies/2024/Film 录影.mkv')).toEqual({ parent: 'My Movies/2024', name: file.name })
    expect(splitKey('.playlist')).toEqual({ parent: '', name: '.playlist' })
    const api = drive()
    for (const item of ['', ' ', ' ..', '. ', '.. ', ' Movies', 'Movies ', 'a\tb', 'a\u001fb', 'a\u007fb']) {
      expect(() => splitKey(`safe/${item}/movie`)).toThrow(new DriveError('invalid'))
      await expect(folderId(api, `safe/${item}/movie`, true)).rejects.toMatchObject({ reason: 'invalid' })
    }
    expect(api.list).not.toHaveBeenCalled()
    expect(api.createFolder).not.toHaveBeenCalled()
    for (const key of ['movie ', ' movies/film', 'movie\n']) {
      expect(() => splitKey(key)).toThrow(new DriveError('invalid'))
    }
  })

  it('preserves file metadata and folder paths in a page without exposing private provider fields', async () => {
    const api = drive([
      folder,
      { ...file, extra: 'private' },
      { ...file, name: 'cover.jpg', id: 'art', revision: undefined },
    ])
    const page = await listFolderPage(api, { id: 'home', path: 'Media' }, 'next')
    expect(api.list).toHaveBeenCalledWith('home', 'next')
    expect(page).toStrictEqual({
      files: [
        { key: 'Media/Film 录影.mkv', name: file.name, objectId: file.id, sizeBytes: 5, revision: 'v2' },
        { key: 'Media/cover.jpg', name: 'cover.jpg', objectId: 'art', sizeBytes: 5 },
      ],
      folders: [{ id: folder.id, path: 'Media/My Movies' }],
      next: null,
    })
    expect(await findFile(api, folder.name)).toBeNull()
    expect(await findFile(api, 'missing')).toBeNull()
    expect(() => named([file, { ...file, id: 'other' }], file.name)).toThrow(new DriveError('conflict'))
  })

  it('rechecks a creation race only for a drive conflict and only accepts a folder', async () => {
    for (const error of [new DriveError('authorization'), { reason: 'conflict' }, new Error('offline')]) {
      const api = drive()
      api.createFolder = async () => {
        throw error
      }
      await expect(folderId(api, folder.name, true)).rejects.toBe(error)
      expect(api.list).toHaveBeenCalledOnce()
    }
    const children: DriveEntry[] = []
    const api = drive(children)
    api.createFolder = async () => {
      children.push(file)
      throw new DriveError('conflict')
    }
    await expect(folderId(api, file.name, true)).rejects.toMatchObject({ reason: 'conflict' })
    expect(api.list).toHaveBeenCalledTimes(2)
  })
})

describe('drive pagination', () => {
  it('rejects invalid entries, duplicate ids and blank page tokens', () => {
    for (const patch of [
      { id: '  ' },
      { name: '  ' },
      { name: 'a/b' },
      { name: 'a\0b' },
      { name: '.. ' },
      { sizeBytes: -1 },
      { sizeBytes: 0.5 },
      { sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(() => checkPage({ items: [{ ...file, ...patch }], next: null })).toThrow(new DriveError('invalid'))
    }
    expect(() => checkPage({ items: [file, { ...file, name: 'other' }], next: null })).toThrow(
      new DriveError('invalid'),
    )
    expect(() => checkPage({ items: [file], next: ' ' })).toThrow(new DriveError('invalid'))
  })

  it('rejects a repeated id across pages and stops on a cursor cycle before requesting a page twice', async () => {
    const tree: DriveTree = {
      rootId: 'root',
      list: async (_, cursor) =>
        cursor === null ? { items: [file], next: 'more' } : { items: [{ ...file, name: 'other' }], next: null },
    }
    await expect(entries(tree, tree.rootId)).rejects.toMatchObject({ reason: 'invalid' })
    const tokens = ['A', 'B', 'A']
    tree.list = vi.fn(async () => ({ items: [], next: tokens.shift() ?? null }))
    await expect(entries(tree, tree.rootId)).rejects.toMatchObject({ reason: 'invalid' })
    expect(tree.list).toHaveBeenCalledTimes(3)
  })

  it('follows at most 500 continuation tokens and includes the final page', async () => {
    function paged(last: number) {
      return {
        rootId: 'root',
        list: async (_: string, cursor: string | null) => {
          const n = Number(cursor)
          return { items: n === last ? [file] : [], next: n === last ? null : String(n + 1) }
        },
      }
    }
    await expect(entries(paged(500), 'root')).resolves.toEqual([file])
    await expect(entries(paged(501), 'root')).rejects.toMatchObject({ reason: 'invalid' })
  })
})
