import { MetadataBusyError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { StorageRecord } from '@server/modules/storage'
import { bookWork } from '@server/test-support/composed-books'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageScanFileRecord, UnidentifiedFilesRepo } from '../ports'
import { scannedFiles } from '../repos/scanned-files'
import type { StorageScanDeps } from './files'
import type { LibraryKind } from './kinds/kind'
import { retryUnidentifiedFiles } from './retry-unidentified'

const SECRET = '0123456789abcdef0123456789abcdef'
const NOW = 1_800_000_000_000

afterEach(() => vi.restoreAllMocks())

function file(path: string, overrides: Partial<StorageScanFileRecord> = {}): StorageScanFileRecord {
  return {
    id: `id-${path}`,
    scanId: 'scan-1',
    storageId: 'storage-1',
    objectKey: `music/${path}`,
    path: `music/${path}`,
    name: path,
    revision: null,
    sizeBytes: 10,
    collectionType: 'music',
    status: 'unidentified',
    reason: 'failed',
    error: 'Complete album details are unavailable.',
    guess: { title: 'Adel 25', creator: 'Adele', year: 2015, seasonNumber: null, episodeNumber: null },
    guessed: true,
    media: null,
    match: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function fakeRepo(rows: StorageScanFileRecord[]) {
  const byKey = new Map(rows.map((row) => [row.objectKey, row]))
  const repo: UnidentifiedFilesRepo = {
    markListed: async () => new Map(),
    forgetMissing: async () => {},
    async record(record) {
      byKey.set(record.objectKey, record)
      return true
    },
    async get(id) {
      return [...byKey.values()].find((row) => row.id === id) ?? null
    },
    async list(input) {
      const items = [...byKey.values()]
        .filter((row) => row.status === input.status)
        .filter((row) => !input.reason || row.reason === input.reason)
        .sort((a, b) => (input.by === 'attempt' ? a.updatedAt - b.updatedAt : a.createdAt - b.createdAt))
        .slice(input.offset, input.offset + input.limit)
      return { items, total: items.length }
    },
    async countByStorage() {
      return {}
    },
    async inFolder() {
      return []
    },
    async forget(_storageId, objectKey) {
      byKey.delete(objectKey)
    },
    async resolve() {
      return true
    },
  }
  return { repo, byKey }
}

async function depsWith(files: StorageScanFileRecord[], locate: LibraryKind['locate']) {
  const { repo, byKey } = fakeRepo(files)
  const storage = {
    id: 'storage-1',
    name: 'Media',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'auto',
    prefix: null,
    capacityBytes: null,
    credentialsEncrypted: await encryptConnectorPayload(SECRET, {
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
    }),
    options: { forcePathStyle: true },
    isDefault: true,
    isEnabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  } as StorageRecord
  const filed = vi.fn(async () => ({ id: 'filed' }))
  const deps = {
    storagesRepo: { getEnabled: async (id: string) => (id === storage.id ? storage : null) },
    libraryCatalog: { file: filed },
    unidentifiedFilesRepo: repo,
    scannedFiles: {
      classify: () => 'music',
      read: () => ({ title: 'Adele', creator: null, year: null, seasonNumber: null, episodeNumber: null }),
    },
    mediaKinds: { ...testMediaKinds, library: [{ ...testMediaKinds.video.library, locate }] },
  }
  return { deps: deps as unknown as StorageScanDeps, byKey, filed, storage }
}

describe('retrying unidentified files', () => {
  it('files one the catalog now answers for, and leaves one it still cannot [spec: library/retry-unidentified]', async () => {
    const locate = vi.fn<LibraryKind['locate']>(async (_deps, source) => {
      const path = source.from === 'scan' ? source.path : ''
      if (path.includes('Still down')) throw new Error('Complete album details are unavailable.')
      return { collection: 'music', items: [] }
    })
    const { deps, byKey, filed } = await depsWith(
      [
        file('Adele/21 (2011)/01 - Rolling in the Deep.flac'),
        file('Adele/25 (2015)/04 - When We Were Young.flac', { objectKey: 'music/Still down.flac' }),
        file('Adele/19 (2008)/01 - Daydreamer.flac', { reason: 'no_match', error: null }),
      ],
      locate,
    )

    expect(await retryUnidentifiedFiles(deps, SECRET, () => NOW)).toEqual({ filed: 1, stillFailing: 1 })
    expect(filed).toHaveBeenCalledOnce()
    expect([...byKey.keys()]).toEqual(['music/Still down.flac', 'music/Adele/19 (2008)/01 - Daydreamer.flac'])
    expect(byKey.get('music/Still down.flac')).toMatchObject({
      reason: 'failed',
      updatedAt: NOW,
      error: 'Complete album details are unavailable.',
    })
    expect(byKey.get('music/Adele/19 (2008)/01 - Daydreamer.flac')).toMatchObject({ reason: 'no_match', updatedAt: 1 })
  })

  it('stops for the catalog to clear instead of marking the file failed [spec: metadata/busy-pauses-background-work]', async () => {
    const busy = new MetadataBusyError(60)
    const { deps, byKey } = await depsWith([file('Adele/21 (2011)/01 - Rolling in the Deep.flac')], async () => {
      throw busy
    })

    await expect(retryUnidentifiedFiles(deps, SECRET, () => NOW)).rejects.toBe(busy)
    expect(byKey.get('music/Adele/21 (2011)/01 - Rolling in the Deep.flac')).toMatchObject({
      reason: 'failed',
      updatedAt: 1,
    })
  })

  it('keeps a file the catalog answers for as one it has no match for', async () => {
    const { deps, byKey } = await depsWith([file('Adele/21 (2011)/01 - Rolling in the Deep.flac')], async () => null)

    expect(await retryUnidentifiedFiles(deps, SECRET, () => NOW)).toEqual({ filed: 0, stillFailing: 0 })
    expect(byKey.get('music/Adele/21 (2011)/01 - Rolling in the Deep.flac')).toMatchObject({
      reason: 'no_match',
      error: null,
      updatedAt: NOW,
    })
  })

  it('rechecks track names on retry, including versions and artist credits [spec: library/retry-unidentified]', async () => {
    const album = {
      mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433',
      albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
      title: 'Still Fantasy',
      names: [{ value: '依然范特西' }],
      artist: 'Jay Chou',
      artists: [{ name: 'Jay Chou', names: [{ value: '周杰倫' }] }],
      releaseYear: '2006',
    }
    const paths = [
      '01. Nine Inch Nails - Intro.flac',
      '01 - 周杰伦 - 夜的第七章.flac',
      '01 - 夜的第七章 (Karaoke Version).flac',
    ]
    const { deps, byKey, filed } = await depsWith(
      paths.map((name) => file(`周杰倫/依然范特西 (2006)/${name}`)),
      testMediaKinds.music.library.locate,
    )
    Object.assign(deps, {
      scannedFiles,
      composedMusicSearch: { albums: async () => ({ results: [album] }) },
      musicDetail: {
        album: async () => ({
          ...album,
          idAliases: [],
          musicbrainzReleaseGroup: null,
          preferredRelease: {},
          coverArt: {},
          media: [{ position: 1, tracks: [{ position: 1, title: '夜的第七章', lengthMs: null }] }],
        }),
      },
      musicLibraryRepo: {
        findAlbum: async (albumKey: string) => ({
          ...album,
          albumKey,
          artistKey: null,
          tracks: [
            { discNumber: 1, trackNumber: 1, title: 'Nine Inch Nails - Intro', songKey: null, durationMs: null },
          ],
        }),
      },
    })
    expect(await retryUnidentifiedFiles(deps, SECRET)).toEqual({ filed: 1, stillFailing: 0 })
    expect(filed).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: expect.stringContaining(paths[1]!) }),
    )
    expect([...byKey.values()]).toMatchObject([{ reason: 'no_match' }, { reason: 'no_match' }])
  })

  it('does not let a numbered file naming a different book inherit a chapter lookup [spec: library/retry-unidentified]', async () => {
    const paths = [
      'Chapter 01.mp3',
      '02 - Dune Messiah.mp3',
      '03 - Chapter 3.mp3',
      '04 - Other Writer -- Other Book.mp3',
      'Chapter 02 - Jane Austen - Emma.mp3',
      'Chapter 03 - Dune Messiah.mp3',
    ]
    const files = paths.map((name) => {
      const path = `Audiobooks/Frank Herbert/Dune (1965)/${name}`
      return file(name, { collectionType: 'books', objectKey: path, path })
    })
    const { deps, byKey } = await depsWith(files, testMediaKinds.book.library.locate)
    const read = vi.fn(async () => ({
      items: [bookWork()],
      pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
    }))
    Object.assign(deps, { scannedFiles, composedBooks: { read } })
    deps.libraryCatalog.knows = async () => true
    expect(await retryUnidentifiedFiles(deps, SECRET)).toEqual({ filed: 2, stillFailing: 0 })
    expect([...byKey.values()]).toMatchObject([
      { name: paths[1], reason: 'no_match' },
      { name: paths[3], reason: 'no_match' },
      { name: paths[4], reason: 'no_match' },
      { name: paths[5], reason: 'no_match' },
    ])
    expect(read).toHaveBeenCalledOnce()
  })

  it('keeps ambiguous books and contrary author or ISBN evidence out of the library [spec: library/retry-unidentified]', async () => {
    const paths = [
      'Books/Dune.epub',
      'Books/Other Author/Dune - Frank Herbert (1965).epub',
      'Books/Frank Herbert/Dune - Frank Herbert (1965).epub',
      'Books/Other Book [9780441013593].epub',
      'Books/9780441013593.epub',
    ]
    const records = paths.map((path) => file(path, { collectionType: 'books', objectKey: path, path }))
    const { deps, byKey } = await depsWith(records, testMediaKinds.book.library.locate)
    const read = async (kind: string) => {
      if (kind === 'work') return bookWork()
      return {
        items: [
          bookWork(),
          bookWork({
            airmetaId: 'ol-OL2W',
            work: 'OL2W',
            authors: [{ airmetaId: null, id: null, name: 'Another Writer' }],
          }),
        ],
        pagination: { page: 1, pageSize: 10, total: 2, totalPages: 1 },
      }
    }
    Object.assign(deps, { scannedFiles, composedBooks: { read } })
    deps.libraryCatalog.knows = async () => true
    expect(await retryUnidentifiedFiles(deps, SECRET)).toEqual({ filed: 2, stillFailing: 0 })
    expect([...byKey.keys()]).toEqual([paths[0], paths[1], paths[3]])
  })

  it('reparses numeric titles on retry and leaves a biography unmatched [spec: library/retry-unidentified]', async () => {
    const paths = ['Audiobooks/George Orwell - 1984.m4b', 'Audiobooks/George Orwell - 1985.m4b']
    const { deps, byKey } = await depsWith(
      paths.map((path) => file(path, { collectionType: 'books', objectKey: path, path })),
      testMediaKinds.book.library.locate,
    )
    const read = async (_kind: string, _path: string, params: URLSearchParams) => {
      const items =
        params.get('q') === '1984 George Orwell'
          ? [
              bookWork({
                title: '1984',
                authors: [{ airmetaId: null, id: null, name: 'George Orwell' }],
                firstPublishYear: 1949,
              }),
            ]
          : [bookWork({ airmetaId: 'ol-OL2W', work: 'OL2W', title: 'George Orwell' })]
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    }
    Object.assign(deps, { scannedFiles, composedBooks: { read } })
    deps.libraryCatalog.knows = async () => true
    expect(await retryUnidentifiedFiles(deps, SECRET, () => NOW)).toEqual({ filed: 1, stillFailing: 0 })
    expect([...byKey.keys()]).toEqual([paths[1]])
    expect(byKey.get(paths[1]!)).toMatchObject({ reason: 'no_match' })
  })

  it('retries standalone audiobooks in one author folder independently [spec: library/retry-unidentified]', async () => {
    const files = ['Dune.m4b', 'Dune Messiah.m4b'].map((name) => {
      const path = `vault/Spoken/Frank Herbert/${name}`
      return file(name, { collectionType: 'books', objectKey: path, path })
    })
    const { deps, byKey, storage } = await depsWith(files, testMediaKinds.book.library.locate)
    storage.prefix = '/vault/'
    storage.options.directories = { audiobook: 'Spoken' }
    const read = vi.fn(async (_kind: string, _path: string, _params: URLSearchParams) => ({
      items: [bookWork({ title: 'Dune' })],
      pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
    }))
    Object.assign(deps, { scannedFiles, composedBooks: { read } })
    deps.libraryCatalog.knows = async () => true
    expect(await retryUnidentifiedFiles(deps, SECRET, () => NOW)).toEqual({ filed: 1, stillFailing: 0 })
    expect(read.mock.calls.map(([, , params]) => params.get('q'))).toEqual([
      'Dune Frank Herbert',
      'Dune Messiah Frank Herbert',
    ])
    expect([...byKey.values()]).toMatchObject([{ name: 'Dune Messiah.m4b', reason: 'no_match' }])
  })

  it('repairs books on each storage using its own shelf [spec: library/retry-unidentified]', async () => {
    const files = ['Dune.m4b', 'Foundation.m4b', '01.mp3', '02.mp3', '03.mp3'].map((name, index) =>
      file(name, {
        collectionType: 'books',
        storageId: index < 2 ? 'storage-1' : index < 4 ? 'storage-2' : 'storage-3',
        objectKey: `vault/Spoken/${name}`,
        path: `vault/Spoken/${name}`,
      }),
    )
    const { deps, byKey } = await depsWith(files, testMediaKinds.book.library.locate)
    const storage = await deps.storagesRepo!.getEnabled('storage-1')
    deps.storagesRepo!.getEnabled = async (id) => ({
      ...storage!,
      id,
      prefix: id === 'storage-3' ? null : '/vault/',
      options: { ...storage!.options, directories: { audiobook: id === 'storage-1' ? 'Spoken' : 'Audio' } },
    })
    const read = vi.fn(async (_kind: string, _path: string, params: URLSearchParams) => {
      const [title, name] = params.get('q')!.split(' ')
      const work = name ? 'OL4W' : title === 'Dune' ? 'OL1W' : title === 'Foundation' ? 'OL2W' : 'OL3W'
      return {
        items: [
          bookWork({
            airmetaId: `ol-${work}`,
            title,
            work,
            authors: name ? [{ airmetaId: null, id: null, name }] : [],
          }),
        ],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      }
    })
    Object.assign(deps, { scannedFiles, composedBooks: { read } })
    deps.libraryCatalog.knows = async () => true
    expect(await retryUnidentifiedFiles(deps, SECRET)).toEqual({ filed: 5, stillFailing: 0 })
    expect(byKey.size).toBe(0)
    expect(read.mock.calls.map(([, , params]) => params.get('q'))).toEqual([
      'Dune',
      'Foundation',
      'Spoken',
      'Spoken vault',
    ])
    expect(vi.mocked(deps.libraryCatalog.file).mock.calls.map(([placement]) => placement.items[0]?.key)).toMatchObject(
      ['OL1W', 'OL2W', 'OL3W', 'OL3W', 'OL4W'].map((work) => ({ type: 'AudioBook', externalId: `ol-${work}` })),
    )
  })

  it('tries the files it waited longest on first', async () => {
    const tried: string[] = []
    const { deps } = await depsWith(
      [
        file('a.flac', { objectKey: 'music/a.flac', updatedAt: 3 }),
        file('b.flac', { objectKey: 'music/b.flac', updatedAt: 1 }),
        file('c.flac', { objectKey: 'music/c.flac', updatedAt: 2 }),
        ...Array.from({ length: 30 }, (_, index) =>
          file(`bulk-${index}.flac`, { objectKey: `music/bulk-${index}.flac`, updatedAt: 100 + index }),
        ),
      ],
      async (_deps, source) => {
        if (source.from === 'scan') tried.push(source.path)
        return null
      },
    )
    await retryUnidentifiedFiles(deps, SECRET, () => NOW)
    expect(tried.slice(0, 3)).toEqual(['music/b.flac', 'music/c.flac', 'music/a.flac'])
  })

  it('fills its batch with files that failed, though older ones with no match come first', async () => {
    const tried: string[] = []
    const { deps } = await depsWith(
      [
        ...Array.from({ length: 40 }, (_, index) =>
          file(`none-${index}.flac`, {
            objectKey: `music/none-${index}.flac`,
            reason: 'no_match',
            error: null,
            updatedAt: index,
          }),
        ),
        file('a.flac', { objectKey: 'music/a.flac', updatedAt: 100 }),
        file('b.flac', { objectKey: 'music/b.flac', updatedAt: 101 }),
      ],
      async (_deps, source) => {
        if (source.from === 'scan') tried.push(source.path)
        return null
      },
    )
    await retryUnidentifiedFiles(deps, SECRET, () => NOW)
    expect(tried).toEqual(['music/a.flac', 'music/b.flac'])
  })
})
