import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryFileRecord } from '../ports'
import type { LibraryDeps } from './deps'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, removeStoredFile: vi.fn() }
})

import { removeStoredFile, type StorageRecord } from '@server/modules/storage'
import { removeLibraryFileWithStoredObject } from './remove-library-file'

const file: LibraryFileRecord = {
  id: 'f'.repeat(32),
  itemId: 'i'.repeat(32),
  itemType: 'Movie',
  storageId: 'st1',
  key: 'Movies/F.mkv',
  path: 'Movies/F.mkv',
  name: 'F.mkv',
  sizeBytes: 6,
  container: 'mkv',
  mediaInfo: null,
  createdAt: 1,
  updatedAt: 1,
}

function storage(over: Partial<StorageRecord> = {}): StorageRecord {
  return {
    id: 'st1',
    name: 'Main',
    kind: 's3',
    endpoint: 'https://s3.test',
    bucket: 'media',
    region: 'auto',
    prefix: null,
    capacityBytes: null,
    credentialsEncrypted: 'sealed',
    options: { forcePathStyle: true },
    isDefault: true,
    isEnabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    ...over,
  }
}

function makeDeps(
  options: {
    file?: LibraryFileRecord | null
    current?: StorageRecord | null
    pages?: Array<{ items: StorageRecord[]; total: number }>
    sharing?: LibraryFileRecord[]
  } = {},
) {
  vi.mocked(removeStoredFile).mockClear()
  const fileValue = options.file === undefined ? file : options.file
  const currentValue = options.current === undefined ? storage() : options.current
  const pages = options.pages ?? [{ items: currentValue ? [currentValue] : [], total: currentValue ? 1 : 0 }]
  const order: string[] = []
  const getFile = vi.fn(async () => fileValue)
  const removeFile = vi.fn(async () => {
    order.push('removeFile')
    return fileValue
  })
  const filesSharingObject = vi.fn(async () => options.sharing ?? [])
  const publish = vi.fn(async () => {
    order.push('publish')
  })
  const get = vi.fn(async () => currentValue)
  const list = vi.fn(
    async ({ page }: { page: number }) => pages[page - 1] ?? { items: [], total: pages[0]?.total ?? 0 },
  )
  const deps = {
    libraryCatalog: { getFile, removeFile, filesSharingObject },
    storagesRepo: { get, list },
    events: { publish },
  } as unknown as LibraryDeps
  return { deps, getFile, removeFile, filesSharingObject, publish, get, list, order }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(removeStoredFile).mockResolvedValue(undefined)
})

describe('removing a library file with its stored object', () => {
  it('A20 handles keep, delete, refusal, shared objects, filtering and paging', async () => {
    const keep = makeDeps()
    await expect(removeLibraryFileWithStoredObject(keep.deps, 'secret', file.id, 'keep')).resolves.toBeUndefined()
    expect(keep.removeFile).toHaveBeenCalledWith(file.id)
    expect(keep.publish).toHaveBeenCalledWith({
      name: 'file.removed',
      payload: { fileId: file.id, itemId: file.itemId },
    })
    expect(removeStoredFile).not.toHaveBeenCalled()
    expect(keep.get).not.toHaveBeenCalled()
    expect(keep.list).not.toHaveBeenCalled()

    const unknown = makeDeps({ file: null })
    await expect(removeLibraryFileWithStoredObject(unknown.deps, 'secret', file.id, 'delete')).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
    expect(removeStoredFile).not.toHaveBeenCalled()
    expect(unknown.removeFile).not.toHaveBeenCalled()
    expect(unknown.publish).not.toHaveBeenCalled()

    const simple = makeDeps()
    vi.mocked(removeStoredFile).mockImplementationOnce(async () => {
      simple.order.push('removeStoredFile')
    })
    await expect(removeLibraryFileWithStoredObject(simple.deps, 'secret', file.id, 'delete')).resolves.toBeUndefined()
    expect(removeStoredFile).toHaveBeenCalledWith(simple.deps, 'secret', {
      storageId: file.storageId,
      objectKey: file.key,
      sizeBytes: file.sizeBytes,
    })
    expect(simple.order).toEqual(['removeStoredFile', 'removeFile', 'publish'])

    const failed = makeDeps()
    vi.mocked(removeStoredFile).mockRejectedValueOnce(new Error('failed'))
    await expect(removeLibraryFileWithStoredObject(failed.deps, 'secret', file.id, 'delete')).rejects.toThrow('failed')
    expect(failed.removeFile).not.toHaveBeenCalled()
    expect(failed.publish).not.toHaveBeenCalled()

    const other = storage({ id: 'st2', name: 'Second' })
    const shared = makeDeps({
      pages: [{ items: [storage(), other], total: 2 }],
      sharing: [{ ...file, id: 'g'.repeat(32), storageId: 'st2' }],
    })
    await expect(removeLibraryFileWithStoredObject(shared.deps, 'secret', file.id, 'delete')).rejects.toThrow(
      /Second.*may hold this same file.*same path.*out first/u,
    )
    expect(shared.filesSharingObject).toHaveBeenCalledWith(['st2'], file.key)
    expect(removeStoredFile).not.toHaveBeenCalled()
    expect(shared.removeFile).not.toHaveBeenCalled()

    const otherKind = storage({ id: 'st2', kind: 'google_drive' })
    const filtered = makeDeps({
      pages: [{ items: [storage(), otherKind], total: 2 }],
    })
    await expect(removeLibraryFileWithStoredObject(filtered.deps, 'secret', file.id, 'delete')).resolves.toBeUndefined()
    expect(filtered.filesSharingObject).not.toHaveBeenCalled()
    expect(removeStoredFile).toHaveBeenCalledOnce()

    const otherEndpoint = storage({ id: 'st3', name: 'Other endpoint', endpoint: 'https://other.test' })
    const mirror = makeDeps({
      pages: [{ items: [storage(), otherEndpoint], total: 2 }],
      sharing: [{ ...file, id: 'g'.repeat(32), storageId: 'st3' }],
    })
    await expect(removeLibraryFileWithStoredObject(mirror.deps, 'secret', file.id, 'delete')).rejects.toThrow(
      /Other endpoint.*may hold this same file/u,
    )
    expect(mirror.filesSharingObject).toHaveBeenCalledWith(['st3'], file.key)
    expect(removeStoredFile).not.toHaveBeenCalled()
    expect(mirror.removeFile).not.toHaveBeenCalled()

    const samePlace = storage({ id: 'st2', name: 'Same place' })
    const differentKey = makeDeps({
      pages: [{ items: [storage(), samePlace], total: 2 }],
      sharing: [
        { ...file, id: 'h'.repeat(32), storageId: 'ghost' },
        { ...file, id: 'g'.repeat(32), storageId: 'st2', key: 'Movies/Other.mkv' },
      ],
    })
    await expect(
      removeLibraryFileWithStoredObject(differentKey.deps, 'secret', file.id, 'delete'),
    ).resolves.toBeUndefined()
    expect(differentKey.filesSharingObject).toHaveBeenCalledWith(['st2'], file.key)
    expect(removeStoredFile).toHaveBeenCalledOnce()

    const noCurrent = makeDeps({ current: null, pages: [{ items: [], total: 0 }] })
    await expect(
      removeLibraryFileWithStoredObject(noCurrent.deps, 'secret', file.id, 'delete'),
    ).resolves.toBeUndefined()
    expect(noCurrent.filesSharingObject).not.toHaveBeenCalled()

    const noRepo = makeDeps()
    const noRepoDeps = { ...noRepo.deps, storagesRepo: undefined } as unknown as LibraryDeps
    await expect(removeLibraryFileWithStoredObject(noRepoDeps, 'secret', file.id, 'delete')).resolves.toBeUndefined()
    expect(noRepo.filesSharingObject).not.toHaveBeenCalled()

    const firstPage = [
      storage(),
      ...Array.from({ length: 99 }, (_, index) => storage({ id: `skip-${index}`, kind: 'google_drive' })),
    ]
    const pagedOther = storage({ id: 'st2', name: 'Page Two' })
    const paged = makeDeps({
      pages: [
        { items: firstPage, total: 101 },
        { items: [pagedOther], total: 101 },
      ],
      sharing: [{ ...file, id: 'g'.repeat(32), storageId: 'st2' }],
    })
    await expect(removeLibraryFileWithStoredObject(paged.deps, 'secret', file.id, 'delete')).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
    expect(paged.list).toHaveBeenNthCalledWith(1, { page: 1, pageSize: 100 })
    expect(paged.list).toHaveBeenNthCalledWith(2, { page: 2, pageSize: 100 })
    expect(paged.filesSharingObject).toHaveBeenCalledWith(['st2'], file.key)
    expect(removeStoredFile).not.toHaveBeenCalled()
  })
})
