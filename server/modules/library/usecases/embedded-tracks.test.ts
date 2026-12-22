import { ResourceNotFoundError, ResourceUnavailableError } from '@server/kernel/errors'
import type { StoredFileAccess } from '@server/modules/storage'
import type { EmbeddedTrack } from '@shared/types/library'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryDeps as Deps } from './deps'
import { listEmbeddedTracks } from './embedded-tracks'

const openStoredFile = vi.hoisted(() => vi.fn())
const readEmbeddedTracks = vi.hoisted(() => vi.fn())
vi.mock('@server/modules/storage', () => ({ openStoredFile, readEmbeddedTracks }))

const secret = '0123456789abcdef0123456789abcdef'
const access: StoredFileAccess = { kind: 'redirect', location: 'https://s3.test/library/Film.mkv' }
const tracks: EmbeddedTrack[] = [
  { kind: 'audio', index: 1, language: 'jpn', title: 'Original', isDefault: true, isForced: false },
  { kind: 'subtitle', index: 1, language: 'eng', title: null, isDefault: false, isForced: false },
]
const file = {
  id: 'file-1',
  storageId: 'storage-1',
  key: 'library/Film.mkv',
  objectKey: 'library/Film.mkv',
  fileName: 'Film.mkv',
  sizeBytes: 5_000,
  updatedAt: 123,
}

function depsFor(kept: EmbeddedTrack[] | null = null) {
  const keep = vi.fn(async () => undefined)
  const deps = {
    mediaFilesRepo: { get: vi.fn(async (id: string) => (id === file.id ? file : null)) },
    embeddedTracksRepo: { get: vi.fn(async () => kept), keep },
  } as unknown as Deps
  return { deps, keep }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('embedded tracks of a filed video', () => {
  it('rejects a file that does not exist', async () => {
    const { deps, keep } = depsFor()
    await expect(listEmbeddedTracks(deps, secret, 'missing')).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(openStoredFile).not.toHaveBeenCalled()
    expect(keep).not.toHaveBeenCalled()
  })

  it('returns kept tracks without opening the storage', async () => {
    const { deps, keep } = depsFor(tracks)
    await expect(listEmbeddedTracks(deps, secret, file.id)).resolves.toEqual(tracks)
    expect(openStoredFile).not.toHaveBeenCalled()
    expect(readEmbeddedTracks).not.toHaveBeenCalled()
    expect(keep).not.toHaveBeenCalled()
  })

  it('reads the header once, returns the tracks and keeps them', async () => {
    const { deps, keep } = depsFor()
    openStoredFile.mockResolvedValueOnce(access)
    readEmbeddedTracks.mockResolvedValueOnce(tracks)
    await expect(listEmbeddedTracks(deps, secret, file.id)).resolves.toEqual(tracks)
    expect(openStoredFile).toHaveBeenCalledWith(deps, secret, {
      storageId: file.storageId,
      objectKey: file.key,
      located: true,
    })
    expect(readEmbeddedTracks).toHaveBeenCalledWith(access, { name: file.fileName, sizeBytes: file.sizeBytes })
    expect(keep).toHaveBeenCalledWith({ id: file.id, updatedAt: file.updatedAt }, tracks)
  })

  it('keeps an empty list read from a readable file', async () => {
    const { deps, keep } = depsFor()
    openStoredFile.mockResolvedValueOnce(access)
    readEmbeddedTracks.mockResolvedValueOnce([])
    await expect(listEmbeddedTracks(deps, secret, file.id)).resolves.toEqual([])
    expect(keep).toHaveBeenCalledWith({ id: file.id, updatedAt: file.updatedAt }, [])
  })

  it('returns no tracks and keeps nothing when the file cannot be read', async () => {
    const { deps, keep } = depsFor()
    openStoredFile.mockResolvedValueOnce(access)
    readEmbeddedTracks.mockResolvedValueOnce(null)
    await expect(listEmbeddedTracks(deps, secret, file.id)).resolves.toEqual([])
    expect(keep).not.toHaveBeenCalled()
  })

  it('says when the stored file is missing, and lists none for an unsupported or HLS storage', async () => {
    const missing = depsFor()
    openStoredFile.mockResolvedValueOnce({ kind: 'missing' })
    await expect(listEmbeddedTracks(missing.deps, secret, file.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(missing.keep).not.toHaveBeenCalled()

    for (const opened of [
      { kind: 'unsupported' as const, storage: 'google-drive' as const },
      {
        kind: 'hls' as const,
        request: { url: 'https://s3.test/Film.mkv', headers: {}, hls: { domains: [] } },
      },
    ]) {
      const { deps, keep } = depsFor()
      openStoredFile.mockResolvedValueOnce(opened)
      await expect(listEmbeddedTracks(deps, secret, file.id)).resolves.toEqual([])
      expect(readEmbeddedTracks).not.toHaveBeenCalled()
      expect(keep).not.toHaveBeenCalled()
    }
  })

  it('says the storage could not be read and keeps nothing', async () => {
    const { deps, keep } = depsFor()
    openStoredFile.mockResolvedValueOnce(access)
    readEmbeddedTracks.mockRejectedValueOnce(new Error('HTTP 500'))
    await expect(listEmbeddedTracks(deps, secret, file.id)).rejects.toBeInstanceOf(ResourceUnavailableError)
    expect(keep).not.toHaveBeenCalled()
  })
})
