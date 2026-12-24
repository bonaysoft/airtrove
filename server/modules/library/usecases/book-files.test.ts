import type { ArchivedFile } from '@server/kernel/domain/media-file'
import {
  MetadataBusyError,
  NoArchivableFilesError,
  ResourceConflictError,
  ResourceNotFoundError,
} from '@server/kernel/errors'
import type { DownloadRecord } from '@server/modules/acquisition'
import { createMemorySiteSettings } from '@server/modules/platform'
import { type ShelfDeps as Deps, getLibraryBook, listLibraryBooks } from '@server/modules/shelf'
import { saveBookProgress } from '@server/modules/shelf/usecases/book-places'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { memoryMemberState } from '@server/test-support/memory-music'
import type { BookDetails } from '@shared/types/metadata'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { placeBookFile } from '../domain/book-file'
import type { CatalogKey } from '../domain/item-keys'
import type { BookLibraryFileRow, BookLibraryRepo, CatalogCard } from '../ports'
import { openLibraryBookFile } from './book-files'
import { downloadBookFormat } from './kinds/book'

const book = testMediaKinds.book

afterEach(() => vi.restoreAllMocks())
beforeEach(() => getBook.mockClear())

const BOOK_KEY = 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded58'
const links = {
  fileContent: (id: string) => `/api/book-library/files/${id}/content`,
  fileDownload: (id: string) => `/api/book-library/files/${id}/content?download=1`,
}

const bookDetails = (): BookDetails => ({
  mediaKey: BOOK_KEY,
  title: 'The Three-Body Problem',
  authors: ['Liu Cixin'],
  authorRefs: [{ name: 'Liu Cixin', id: 'OL1A' }],
  languages: ['eng'],
  firstPublishYear: 2008,
  coverUrl: 'https://covers/1.jpg',
  isbnCandidates: [],
  editionKeys: [],
  aliases: [],
  description: null,
  subjects: ['Science fiction'],
  covers: [],
  workKey: BOOK_KEY,
  editionKey: null,
  editions: [],
})
const getBook = vi.fn(async () => bookDetails())
vi.mock('@server/modules/metadata/usecases/books', () => ({ getBook: () => getBook() }))

const JIANG_KEY = 'airmeta:book:01a29bea-7650-7200-9694-f2b53cdfee8a'
const HONG_LOU_MENG_KEY = 'airmeta:book:01a27d5f-3afe-7a2c-bd26-801342ebf47a'

const jiangCheng = (): BookDetails => ({
  mediaKey: JIANG_KEY,
  title: 'Jiang cheng =',
  authors: ['Peter Hessler'],
  authorRefs: [
    {
      id: null,
      name: 'Peter Hessler',
      names: [
        { value: 'Peter Hessler', locale: null, primary: true },
        { value: 'Hessler, Peter, 1969-', locale: null, primary: false },
      ],
    },
  ],
  languages: [],
  firstPublishYear: 2012,
  coverUrl: null,
  isbnCandidates: ['9787532756728'],
  editionKeys: [],
  aliases: [],
  description: null,
  subjects: [],
  covers: [],
  workKey: null,
  editionKey: null,
  editions: [],
  degraded: true,
  degradedSources: ['doubanbook'],
  source: { provider: 'openlibrary', url: 'https://openlibrary.org/works/OL19369122W' },
})

const hongLouMeng = (): BookDetails => ({
  mediaKey: HONG_LOU_MENG_KEY,
  title: 'Hong lou meng',
  authors: ['Tsʻao, Hsüeh-chʻin.', 'Cao xue qin'],
  authorRefs: [
    {
      id: null,
      name: 'Tsʻao, Hsüeh-chʻin.',
      names: [{ value: 'Cao Xueqin', locale: null, primary: true }],
    },
  ],
  languages: [],
  firstPublishYear: 1900,
  coverUrl: null,
  isbnCandidates: [],
  editionKeys: [],
  aliases: [],
  description: null,
  subjects: [],
  covers: [],
  workKey: null,
  editionKey: null,
  editions: [],
  degraded: true,
  degradedSources: ['doubanbook'],
  source: { provider: 'openlibrary', url: 'https://openlibrary.org/works/OL11675949W' },
})

const openArchivedFile = vi.fn(async () => ({ kind: 'redirect' as const, location: 'https://s3/file' }))
vi.mock('@server/modules/storage', async (original) => ({
  ...(await original<object>()),
  openArchivedFile: (...args: unknown[]) => openArchivedFile(...(args as [])),
}))

function archived(overrides: Partial<ArchivedFile> = {}): ArchivedFile {
  return {
    downloadId: 'download-1',
    mediaKey: BOOK_KEY,
    releaseTitle: 'The Three-Body Problem EPUB',
    infoHash: null,
    storageId: 'storage-1',
    objectKey: 'Ebooks/Liu Cixin/The Three-Body Problem - Liu Cixin (2008).epub',
    fileName: 'The Three-Body Problem - Liu Cixin (2008).epub',
    contentType: 'application/epub+zip',
    sizeBytes: 10,
    fileIdx: 0,
    category: null,
    ...overrides,
  }
}

function fakeDeps() {
  const rows: BookLibraryFileRow[] = []
  const cards = new Map<string, CatalogCard>()
  const memberState = memoryMemberState()
  const bookLibraryRepo: BookLibraryRepo = {
    async listFiles(bookKey) {
      return rows.filter((row) => !bookKey || row.book.bookKey === bookKey)
    },
    async getFile(id) {
      return rows.find((row) => row.id === id) ?? null
    },
  }
  const deps = {
    bookLibraryRepo,
    memberStateRepo: memberState.repo,
    libraryCatalog: {
      knows: async (key: CatalogKey) => cards.has(JSON.stringify(key)),
      find: async (key: CatalogKey) => (cards.has(JSON.stringify(key)) ? JSON.stringify(key) : null),
      views: async (ids: string[]) =>
        new Map(
          ids.map((id) => {
            const card = cards.get(id)!
            return [
              id,
              {
                mediaKey: `airmeta:book:${JSON.parse(id).externalId}`,
                title: card.title,
                creators: card.details?.creators ?? [],
              },
            ]
          }),
        ),
      async describe({ items: [node] }: { items: Array<{ key: CatalogKey; card?: CatalogCard }> }) {
        if (node.card) cards.set(JSON.stringify(node.key), node.card)
      },
    },
    siteSettings: createMemorySiteSettings(),
  } as unknown as Deps
  async function file(input: ArchivedFile, on: Deps = deps): Promise<boolean> {
    const placement = await book.library.locate(on, { from: 'download', file: input })
    if (!placement) return false
    const [node] = placement.items
    const item = JSON.stringify(node.key)
    if (node.card) cards.set(item, node.card)
    const card = cards.get(item) as CatalogCard
    if (rows.some((row) => row.objectKey === input.objectKey)) return true
    const format = node.key.type === 'AudioBook' ? 'audiobook' : 'ebook'
    rows.push({
      id: `file-${rows.length + 1}`,
      itemId: item,
      ...(placeBookFile(input.objectKey, format) as NonNullable<ReturnType<typeof placeBookFile>>),
      storageId: input.storageId,
      key: input.objectKey,
      objectKey: input.objectKey,
      fileName: input.fileName,
      sizeBytes: input.sizeBytes,
      createdAt: rows.length,
      book: {
        bookKey: input.mediaKey,
        title: card.title,
        authors: card.details?.creators ?? [],
        authorRefs: card.details?.authorRefs,
        firstPublishYear: card.year ?? null,
        coverUrl: card.details?.posterPath ?? null,
        subjects: card.details?.genres ?? [],
      },
    })
    return true
  }
  return { deps, rows, memberState, file }
}

describe('book index', () => {
  it('names the formats a download fetches and the folders they go to', async () => {
    const { deps } = fakeDeps()
    const download = (category: string | null, resourceKey = BOOK_KEY) =>
      ({ id: 'd', resourceKey, spec: { title: 'Three Body', category } }) as unknown as DownloadRecord
    expect(book.library.owns({ mediaKey: BOOK_KEY })).toBe(true)
    expect(book.library.owns({ mediaKey: 'openlibrary:edition:OL1M' })).toBe(false)
    expect(book.library.owns({ mediaKey: 'tmdb:movie:1' })).toBe(false)
    expect(downloadBookFormat('media:audiobook')).toBe('audiobook')
    expect(downloadBookFormat('media:ebook')).toBe('ebook')
    expect(downloadBookFormat(null)).toBe('ebook')
    const expected = { kind: 'book', title: 'The Three-Body Problem', author: 'Liu Cixin', year: 2008 }
    getBook.mockResolvedValueOnce({
      ...bookDetails(),
      names: [{ value: '三體', primary: false }],
      authorRefs: [{ id: 'OL1A', name: 'Liu Cixin', names: [{ value: '刘慈欣' }] }],
    })
    expect(await book.acquisition.archiveSubject(deps, download(null))).toMatchObject({
      ...expected,
      titles: expect.arrayContaining(['The Three-Body Problem', '三體']),
      creators: expect.arrayContaining(['Liu Cixin', '刘慈欣']),
    })
    expect(await book.acquisition.archiveSubject(deps, download(null))).toMatchObject({ ...expected, format: 'ebook' })
    expect(await book.acquisition.archiveSubject(deps, download('media:audiobook'))).toMatchObject({
      ...expected,
      format: 'audiobook',
    })
    getBook.mockRejectedValueOnce(new Error('down'))
    await expect(book.acquisition.archiveSubject(deps, download(null))).rejects.toBeInstanceOf(MetadataBusyError)
    getBook.mockResolvedValueOnce({ ...bookDetails(), degraded: true })
    await expect(book.acquisition.archiveSubject(deps, download(null))).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(await book.acquisition.archiveSubject(deps, download(null, 'tmdb:movie:1'))).toBeNull()
  })

  it('files only the downloaded files that name the book [spec: books/filing/file-names-the-book]', async () => {
    const { rows, file } = fakeDeps()
    expect(await file(archived())).toBe(true)
    expect(
      await file(
        archived({
          category: 'media:audiobook',
          objectKey: 'Audiobooks/Jane Austen/Pride and Prejudice (1853)/Austen, Jane -- Emma -- Disc 01 of 13.mp3',
          fileName: 'Austen, Jane -- Emma -- Disc 01 of 13.mp3',
          contentType: 'audio/mpeg',
        }),
      ),
    ).toBe(false)
    expect(
      await file(
        archived({
          objectKey: 'Ebooks/余华/活着 (2012)/Dungeon Crawler Carl by Matt Dinniman.epub',
          fileName: 'Dungeon Crawler Carl by Matt Dinniman.epub',
        }),
      ),
    ).toBe(false)
    expect(rows).toHaveLength(1)
  })

  it('accepts credited author and book spellings and preserves the catalog title [spec: books/filing/file-names-the-book]', async () => {
    const { deps, file } = fakeDeps()
    getBook.mockResolvedValueOnce({
      ...bookDetails(),
      aliases: ['三體'],
      authorRefs: [{ id: 'OL1A', name: 'Liu Cixin', names: [{ value: '刘慈欣' }] }],
    })
    const fileName = '三体 - 劉慈欣 (2008).epub'
    expect(await file(archived({ objectKey: `vault/Library/Reading/劉慈欣/${fileName}`, fileName }))).toBe(true)
    const details = await getLibraryBook(deps, 'reader', BOOK_KEY, links)
    expect(details?.files[0]).toMatchObject({ fileName, title: 'The Three-Body Problem' })
  })

  it('compares every download with the requested work even after its card is known [spec: books/filing/file-names-the-book]', async () => {
    const { file } = fakeDeps()
    const ebook = (name: string) => file(archived({ objectKey: `Ebooks/Liu Cixin/${name}`, fileName: name }))
    const audio = (name: string) =>
      file(
        archived({
          category: 'media:audiobook',
          objectKey: `Audiobooks/Liu Cixin/${name}`,
          fileName: name.split('/').at(-1),
        }),
      )
    expect(await ebook('The Three-Body Problem - Liu Cixin (2008).epub')).toBe(true)
    expect(await ebook('The Dark Forest - Liu Cixin (2008).epub')).toBe(false)
    expect(await ebook('The Three-Body Problem - Other Author.epub')).toBe(false)
    expect(await audio('The Three-Body Problem (2008).m4b')).toBe(true)
    expect(await audio('The Dark Forest.m4b')).toBe(false)
    expect(await audio('The Three-Body Problem (2008)/Chapter 01.mp3')).toBe(true)
    expect(await audio('The Dark Forest (2008)/Chapter 02.mp3')).toBe(false)
    expect(await audio('The Three-Body Problem (2008)/02 - The Dark Forest.mp3')).toBe(false)
  })

  it('searches for a book by its author without a nationality mark [spec: books/filing/author-nationality-mark]', async () => {
    const { deps } = fakeDeps()
    getBook.mockResolvedValueOnce({
      ...bookDetails(),
      title: '1984',
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [{ id: 'OL2A', name: '(英) 乔治·奥威尔' }],
    })
    const request = { mediaKey: BOOK_KEY } as Parameters<typeof book.acquisition.searchPlan>[1]
    const plan = await book.acquisition.searchPlan(deps, request, { bookFormat: 'ebook' })
    expect(plan.inputs[0]).toMatchObject({ query: '1984 乔治·奥威尔' })
    expect(plan.inputs.map(({ query }) => query).join(' ')).not.toMatch(/英/u)
    if (plan.target.kind !== 'book') throw new Error('expected a book target')
    expect(plan.target.subject?.creators).toContain('乔治·奥威尔')
    expect(plan.target.subject?.creators?.join(' ')).not.toMatch(/英/u)
  })

  it('files a download whose folder names the author without the nationality mark [spec: books/filing/author-nationality-mark]', async () => {
    const { file } = fakeDeps()
    const orwell = {
      ...bookDetails(),
      title: '1984',
      aliases: ['Nineteen Eighty-Four'],
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [{ id: 'OL2A', name: '[英] 乔治·奥威尔', names: [{ value: 'George Orwell' }] }],
      firstPublishYear: 1949,
    }
    getBook.mockResolvedValue(orwell)
    const ebook = (objectKey: string) => file(archived({ objectKey, fileName: objectKey.split('/').at(-1) }))
    expect(await ebook('Ebooks/乔治·奥威尔/1984 - 乔治·奥威尔 (1949).epub')).toBe(true)
    expect(await ebook('Ebooks/George Orwell/Nineteen Eighty-Four - George Orwell (1949).epub')).toBe(true)
    expect(await ebook('Ebooks/乔治·奥威尔/Animal Farm - 乔治·奥威尔 (1945).epub')).toBe(false)
    getBook.mockImplementation(async () => bookDetails())
  })

  it('searches for the asked-for format, and names its folder though the catalog cannot keep the book', async () => {
    const { deps } = fakeDeps()
    const request = { mediaKey: BOOK_KEY } as Parameters<typeof book.acquisition.searchPlan>[1]
    const ebook = await book.acquisition.searchPlan(deps, request, { bookFormat: 'ebook' })
    expect(ebook).toMatchObject({
      display: { title: 'The Three-Body Problem', year: '2008', imageUrl: 'https://covers/1.jpg' },
      target: {
        kind: 'book',
        bookFormat: 'ebook',
        subject: { titles: ['The Three-Body Problem'], year: '2008', imdbId: null, tmdbId: null },
      },
      inputs: [
        { query: 'The Three-Body Problem Liu Cixin', searchType: 'booksearch', categories: [7000, 7020] },
        { query: 'The Three-Body Problem Liu Cixin', searchType: 'booksearch' },
      ],
    })
    const audiobook = await book.acquisition.searchPlan(deps, request, { bookFormat: 'audiobook' })
    expect(audiobook).toMatchObject({
      target: { kind: 'book', bookFormat: 'audiobook', subject: { titles: ['The Three-Body Problem'] } },
      inputs: [
        { query: 'The Three-Body Problem Liu Cixin', searchType: 'search', categories: [3030] },
        { query: 'The Three-Body Problem Liu Cixin audiobook', searchType: 'search' },
      ],
    })
    expect(book.library.itemKey(BOOK_KEY)).toMatchObject({ type: 'Book' })
    expect(book.library.itemKey(BOOK_KEY, 'audiobook')).toMatchObject({ type: 'AudioBook' })

    const failing = {
      ...deps,
      libraryCatalog: { describe: async () => Promise.reject(new Error('D1 down')) },
    } as unknown as Deps
    const download = { id: 'd', resourceKey: BOOK_KEY, spec: { title: 'Three Body', category: null } }
    await expect(
      book.acquisition.archiveSubject(failing, download as unknown as DownloadRecord),
    ).resolves.toMatchObject({
      kind: 'book',
      format: 'ebook',
      title: 'The Three-Body Problem',
      author: 'Liu Cixin',
      year: 2008,
    })
  })

  it('files a download of a degraded Douban-only book with its card, and refuses another title', async () => {
    const orwell = {
      ...bookDetails(),
      title: '1984',
      originalTitle: 'Nineteen Eighty-Four',
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [{ id: null, name: '[英] 乔治·奥威尔', names: [{ value: 'George Orwell' }] }],
      firstPublishYear: 2010,
      degraded: true,
      source: { provider: 'doubanbook' as const, url: 'https://book.douban.com/subject/4820710/' },
    }
    const first = fakeDeps()
    getBook.mockResolvedValueOnce(orwell)
    expect(
      await first.file(
        archived({
          objectKey: 'Ebooks/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
          fileName: '1984 - 乔治·奥威尔 (2010).epub',
        }),
      ),
    ).toBe(true)
    expect(first.rows[0]?.book.title).toBe('1984')
    const second = fakeDeps()
    getBook.mockResolvedValueOnce(orwell)
    expect(
      await second.file(
        archived({
          objectKey: 'Ebooks/乔治·奥威尔/动物农场 - 乔治·奥威尔 (2010).epub',
          fileName: '动物农场 - 乔治·奥威尔 (2010).epub',
        }),
      ),
    ).toBe(false)
    expect(second.rows).toHaveLength(0)
  })

  it('refuses a degraded Open Library book in both paths', async () => {
    const degraded = {
      ...bookDetails(),
      degraded: true,
      source: { provider: 'openlibrary' as const, url: 'https://openlibrary.org/works/OL1W' },
    }
    const { deps, rows, file } = fakeDeps()
    const download = { id: 'd', resourceKey: BOOK_KEY, spec: { title: 'Three Body', category: null } }
    getBook.mockResolvedValueOnce(degraded)
    await expect(book.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
    getBook.mockResolvedValueOnce(degraded)
    expect(await file(archived())).toBe(false)
    expect(rows).toHaveLength(0)
  })

  it('refuses a degraded Douban-only book whose evidence is missing', async () => {
    const source = { provider: 'doubanbook' as const, url: 'https://book.douban.com/subject/4820710/' }
    const { deps, rows, file } = fakeDeps()
    const download = { id: 'd', resourceKey: BOOK_KEY, spec: { title: 'Three Body', category: null } }
    const blank = { ...bookDetails(), title: ' ', originalTitle: 'The Three-Body Problem', degraded: true, source }
    getBook.mockResolvedValueOnce(blank)
    await expect(book.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
    getBook.mockResolvedValueOnce(blank)
    expect(await file(archived())).toBe(false)
    expect(rows).toHaveLength(0)
    getBook.mockResolvedValueOnce({ ...bookDetails(), authors: [], authorRefs: [], degraded: true, source })
    await expect(book.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
  })

  it('files a degraded Open Library book whose title and author it gives', async () => {
    const { rows, file } = fakeDeps()
    getBook.mockResolvedValueOnce(jiangCheng())
    expect(
      await file(
        archived({
          mediaKey: JIANG_KEY,
          objectKey: 'Ebooks/Peter Hessler/Jiang cheng = - Peter Hessler (2012).epub',
          fileName: 'Jiang cheng = - Peter Hessler (2012).epub',
        }),
      ),
    ).toBe(true)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.book).toMatchObject({ bookKey: JIANG_KEY, title: 'Jiang cheng =' })
    getBook.mockResolvedValueOnce(jiangCheng())
    expect(
      await file(
        archived({
          mediaKey: JIANG_KEY,
          objectKey: 'Ebooks/Peter Hessler/Oracle Bones - Peter Hessler (2012).epub',
          fileName: 'Oracle Bones - Peter Hessler (2012).epub',
        }),
      ),
    ).toBe(false)
    expect(rows).toHaveLength(1)
  })

  it('files a degraded Open Library book under the author credit it gives', async () => {
    const { rows, file } = fakeDeps()
    getBook.mockResolvedValueOnce(hongLouMeng())
    expect(
      await file(
        archived({
          mediaKey: HONG_LOU_MENG_KEY,
          objectKey: 'Ebooks/Tsʻao, Hsüeh-chʻin/Hong lou meng - Tsʻao, Hsüeh-chʻin (1900).epub',
          fileName: 'Hong lou meng - Tsʻao, Hsüeh-chʻin (1900).epub',
        }),
      ),
    ).toBe(true)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.book).toMatchObject({ bookKey: HONG_LOU_MENG_KEY, title: 'Hong lou meng' })
  })

  it('refuses a degraded Open Library book whose own details may be out of date or whose evidence is missing', async () => {
    const download = { id: 'd', resourceKey: BOOK_KEY, spec: { title: 'Three Body', category: null } }
    for (const details of [
      { ...jiangCheng(), degradedSources: ['openlibrary'] },
      { ...jiangCheng(), degradedSources: ['openlibrary', 'doubanbook'] },
      { ...jiangCheng(), degradedSources: [] },
      { ...jiangCheng(), source: null },
      { ...jiangCheng(), title: ' ' },
    ]) {
      const { deps, rows, file } = fakeDeps()
      getBook.mockResolvedValueOnce(details)
      await expect(book.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).rejects.toBeInstanceOf(
        NoArchivableFilesError,
      )
      getBook.mockResolvedValueOnce(details)
      expect(
        await file(
          archived({
            mediaKey: JIANG_KEY,
            objectKey: 'Ebooks/Peter Hessler/Jiang cheng = - Peter Hessler (2012).epub',
            fileName: 'Jiang cheng = - Peter Hessler (2012).epub',
          }),
        ),
      ).toBe(false)
      expect(rows).toHaveLength(0)
    }
    for (const details of [
      { ...jiangCheng(), authors: [], authorRefs: [] },
      { ...jiangCheng(), authors: ['Unknown author'], authorRefs: [{ id: null, name: 'Unknown author' }] },
    ]) {
      const { deps } = fakeDeps()
      getBook.mockResolvedValueOnce(details)
      await expect(book.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).rejects.toBeInstanceOf(
        NoArchivableFilesError,
      )
    }
  })

  it('still archives and files a degraded Douban-only book whose Open Library read is out of date', async () => {
    const { deps, rows, file } = fakeDeps()
    const orwell = {
      ...bookDetails(),
      title: '1984',
      originalTitle: 'Nineteen Eighty-Four',
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [{ id: null, name: '[英] 乔治·奥威尔', names: [{ value: 'George Orwell' }] }],
      firstPublishYear: 2010,
      degraded: true,
      degradedSources: ['openlibrary'],
      source: { provider: 'doubanbook' as const, url: 'https://book.douban.com/subject/4820710/' },
    }
    const download = { id: 'd', resourceKey: BOOK_KEY, spec: { title: '1984 EPUB', category: null } }
    getBook.mockResolvedValueOnce(orwell)
    await expect(book.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).resolves.toMatchObject({
      kind: 'book',
      title: '1984',
    })
    getBook.mockResolvedValueOnce(orwell)
    expect(
      await file(
        archived({
          objectKey: 'Ebooks/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
          fileName: '1984 - 乔治·奥威尔 (2010).epub',
        }),
      ),
    ).toBe(true)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.book.title).toBe('1984')
  })

  it('files a book AirMeta composed without Open Library with its card on the item, read once', async () => {
    const mediaKey = 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59'
    getBook.mockResolvedValueOnce({ ...bookDetails(), mediaKey })
    const { deps, file } = fakeDeps()
    const jobs: (() => Promise<void>)[] = []
    const fixture = {
      ...deps,
      defer: (job: () => Promise<void>) => jobs.push(job),
      siteSettings: createMemorySiteSettings(),
    } as unknown as Deps
    await file(archived({ mediaKey }), fixture)
    expect(
      await file(
        archived({
          mediaKey,
          objectKey: 'Ebooks/Liu Cixin/The Three-Body Problem.pdf',
          fileName: 'The Three-Body Problem.pdf',
        }),
        fixture,
      ),
    ).toBe(true)
    expect(jobs).toHaveLength(0)
    expect(getBook).toHaveBeenCalledOnce()
    const [book] = await listLibraryBooks(fixture, 'reader')
    expect(book).toMatchObject({ mediaKey, title: 'The Three-Body Problem' })
  })

  it('files an ebook and an audiobook under one book, each member with their own place [spec: books/pages/two-formats]', async () => {
    const { deps, rows, memberState, file } = fakeDeps()
    expect(await file(archived())).toBe(true)
    expect(
      await file(
        archived({
          objectKey: 'Ebooks/Liu Cixin/The Three-Body Problem.pdf',
          fileName: 'The Three-Body Problem.pdf',
          contentType: null,
        }),
      ),
    ).toBe(true)
    for (const name of ['02 - Chapter 2.mp3', '01 - Chapter 1.mp3']) {
      expect(
        await file(
          archived({
            category: 'media:audiobook',
            objectKey: `Audiobooks/Liu Cixin/The Three-Body Problem (2008)/${name}`,
            fileName: name,
          }),
        ),
      ).toBe(true)
    }
    await file(archived())
    expect(await file(archived({ objectKey: 'x/cover.jpg', fileName: 'cover.jpg' }))).toBe(false)
    expect(await file(archived({ mediaKey: 'tmdb:movie:1' }))).toBe(false)
    expect(rows).toHaveLength(4)
    expect(getBook).toHaveBeenCalledTimes(2)
    expect(new Set(rows.map((row) => row.itemId)).size).toBe(2)

    const [book] = await listLibraryBooks(deps, 'reader')
    expect(book).toMatchObject({
      mediaKey: BOOK_KEY,
      title: 'The Three-Body Problem',
      formats: ['ebook', 'audiobook'],
      subjects: ['Science fiction'],
      authorRefs: [{ name: 'Liu Cixin', id: 'OL1A' }],
      authorIds: ['OL1A'],
      progress: [],
    })
    const details = await getLibraryBook(deps, 'reader', BOOK_KEY, links)
    expect(details?.files.map((file) => [file.format, file.fileFormat, file.title])).toEqual([
      ['ebook', 'epub', 'The Three-Body Problem'],
      ['ebook', 'pdf', 'The Three-Body Problem'],
      ['audiobook', 'mp3', 'Chapter 1'],
      ['audiobook', 'mp3', 'Chapter 2'],
    ])
    const [epub, , , part2] = details?.files ?? []
    expect(epub.downloadUrl).toBe(`/api/book-library/files/${epub.id}/content?download=1`)

    await saveBookProgress(deps, 'reader', BOOK_KEY, 'ebook', { fileId: epub.id, location: 'cfi', fraction: 0.4 }, 1)
    const saved = await saveBookProgress(
      deps,
      'reader',
      BOOK_KEY,
      'audiobook',
      { fileId: part2.id, location: '12', fraction: 1.5, chapter: 'Three Body' },
      2,
    )
    expect(saved).toEqual({
      format: 'audiobook',
      fileId: part2.id,
      location: '12',
      fraction: 1,
      chapter: 'Three Body',
      updatedAt: new Date(2).toISOString(),
    })
    const mine = await getLibraryBook(deps, 'reader', BOOK_KEY, links)
    expect(mine?.book.progress.map((item) => [item.format, item.chapter])).toEqual([
      ['ebook', null],
      ['audiobook', 'Three Body'],
    ])
    const ebookItem = rows.find((row) => row.id === epub.id)?.itemId as string
    const audiobookItem = rows.find((row) => row.id === part2.id)?.itemId as string
    expect(ebookItem).not.toBe(audiobookItem)
    expect(memberState.places.get('reader')?.get(ebookItem)).toMatchObject({ fileId: epub.id, fraction: 0.4 })
    expect(memberState.places.get('reader')?.get(audiobookItem)).toMatchObject({ fileId: part2.id, fraction: 1 })
    expect(memberState.marks.get('reader')?.get(ebookItem)?.playedAt).toBeNull()
    expect(memberState.marks.get('reader')?.get(audiobookItem)?.playedAt).toBe(2)
    expect((await getLibraryBook(deps, 'other', BOOK_KEY, links))?.book.progress).toEqual([])
    expect(await getLibraryBook(deps, 'reader', 'airmeta:book:ol-OL1W', links)).toBeNull()

    await expect(
      saveBookProgress(deps, 'reader', BOOK_KEY, 'audiobook', { fileId: epub.id, location: '1', fraction: 0 }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
    await expect(
      saveBookProgress(deps, 'reader', 'airmeta:book:ol-OL1W', 'ebook', {
        fileId: epub.id,
        location: '1',
        fraction: 0,
      }),
    ).rejects.toBeInstanceOf(ResourceNotFoundError)
  })

  it('opens a held file with its name and kind', async () => {
    const { deps, file } = fakeDeps()
    await file(archived())
    const [held] = (await getLibraryBook(deps, 'reader', BOOK_KEY, links))?.files ?? []
    const opened = await openLibraryBookFile(deps, 'secret', { fileId: held.id, method: 'GET', download: true })
    expect(opened).toEqual({
      stream: { kind: 'redirect', location: 'https://s3/file' },
      fileName: 'The Three-Body Problem - Liu Cixin (2008).epub',
      contentType: 'application/epub+zip',
    })
    await expect(openLibraryBookFile(deps, 'secret', { fileId: 'missing', method: 'GET' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
  })

  it('serves an ebook the reader opens through the Worker, and redirects downloads and audiobooks', async () => {
    const { deps, file } = fakeDeps()
    const proxied = new Response('epub bytes', { status: 206 })
    const proxy = vi.fn(async () => proxied)
    const withProxy = { ...deps, storedFileProxy: { fetch: proxy } } as unknown as Deps
    await file(archived(), withProxy)
    const [ebook] = (await getLibraryBook(withProxy, 'reader', BOOK_KEY, links))?.files ?? []

    const read = await openLibraryBookFile(withProxy, 'secret', { fileId: ebook.id, method: 'GET', range: 'bytes=0-9' })
    expect(read.stream).toEqual({ kind: 'proxied', response: proxied })
    expect(proxy).toHaveBeenCalledWith({ url: 'https://s3/file', headers: {} }, { method: 'GET', range: 'bytes=0-9' })

    const download = await openLibraryBookFile(withProxy, 'secret', { fileId: ebook.id, method: 'GET', download: true })
    expect(download.stream).toEqual({ kind: 'redirect', location: 'https://s3/file' })

    await file(
      archived({
        category: 'media:audiobook',
        objectKey: 'Audiobooks/Liu Cixin/The Three-Body Problem (2008)/01.mp3',
        fileName: '01.mp3',
      }),
      withProxy,
    )
    const audio = (await getLibraryBook(withProxy, 'reader', BOOK_KEY, links))?.files.find(
      (f) => f.format === 'audiobook',
    )
    expect(audio).toBeDefined()
    const listen = await openLibraryBookFile(withProxy, 'secret', { fileId: audio?.id ?? '', method: 'GET' })
    expect(listen.stream).toEqual({ kind: 'redirect', location: 'https://s3/file' })
    expect(proxy).toHaveBeenCalledOnce()
  })

  it('lists the formats the browser reader opens first, each with its kind', async () => {
    const { deps, file } = fakeDeps()
    for (const extension of ['djvu', 'pdf', 'cbz', 'azw3', 'epub', 'mobi']) {
      const name = `The Three-Body Problem.${extension}`
      await file(archived({ objectKey: `Ebooks/Liu Cixin/${name}`, fileName: name }))
    }
    const files = (await getLibraryBook(deps, 'reader', BOOK_KEY, links))?.files ?? []
    expect(files.map((file) => file.fileFormat)).toEqual(['epub', 'azw3', 'mobi', 'pdf', 'cbz', 'djvu'])
    const cbz = files.find((file) => file.fileFormat === 'cbz')
    const opened = await openLibraryBookFile(deps, 'secret', { fileId: cbz?.id ?? '', method: 'GET', download: true })
    expect(opened.contentType).toBe('application/vnd.comicbook+zip')
  })
})
