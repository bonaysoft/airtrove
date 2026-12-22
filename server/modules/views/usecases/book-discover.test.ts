import { MetadataBusyError } from '@server/kernel/errors'
import { listLibraryBooks } from '@server/modules/shelf'
import type { BookSearchItem } from '@shared/types/metadata'
import { describe, expect, it, vi } from 'vitest'
import { getBookDiscover } from './book-discover'
import { discoverBooks, readDoubanBookChart } from './book-pages'
import type { Deps } from './deps'

vi.mock(import('./book-pages'), async (original) => ({
  ...(await original()),
  discoverBooks: vi.fn(),
  readDoubanBookChart: vi.fn(),
}))
vi.mock('@server/modules/shelf', async (original) => ({
  ...(await original<typeof import('@server/modules/shelf')>()),
  listLibraryBooks: vi.fn(),
}))

const chartBook: BookSearchItem = {
  mediaKey: 'doubanbook:book:1001',
  title: '同名书',
  authors: ['作者'],
  languages: ['chi'],
  firstPublishYear: null,
  coverUrl: null,
  isbnCandidates: [],
  editionKeys: [],
  aliases: [],
}

function shelves() {
  const page = { results: [], page: 1, pageSize: 24, totalResults: 0, totalPages: 0 }
  vi.mocked(discoverBooks).mockReset().mockResolvedValue(page)
  vi.mocked(readDoubanBookChart).mockReset().mockResolvedValue(page)
  vi.mocked(listLibraryBooks).mockReset().mockResolvedValue([])
  return {} as Deps
}

describe('book Discover shelves', () => {
  it('reads the fixed shelves and isolates individual provider failures', async () => {
    const deps = shelves()
    vi.mocked(readDoubanBookChart).mockRejectedValueOnce(new Error('unavailable'))
    const result = await getBookDiscover(deps, 'reader', 'zh-CN')
    expect(Object.keys(result.shelves)).toHaveLength(8)
    expect(result.shelves['douban-new']).toEqual([])
    expect(result.library).toEqual([])
    expect(discoverBooks).toHaveBeenCalledTimes(6)
    expect(readDoubanBookChart).toHaveBeenCalledTimes(2)
  })

  it('leaves the Douban shelves out unless the reader reads Chinese [spec: books/discovery/douban-charts]', async () => {
    const deps = shelves()
    const result = await getBookDiscover(deps, 'reader', 'en-US')
    expect(Object.keys(result.shelves)).toHaveLength(6)
    expect(result.shelves).not.toHaveProperty('douban-new')
    expect(result.shelves).not.toHaveProperty('douban-top250')
    expect(readDoubanBookChart).not.toHaveBeenCalled()
    expect((await getBookDiscover(shelves(), 'reader')).shelves).not.toHaveProperty('douban-top250')
  })

  it('adds library status to Douban shelves using the available library ids', async () => {
    const deps = shelves()
    const other = { ...chartBook, mediaKey: 'doubanbook:book:1002' }
    const page = { page: 1, pageSize: 24, totalResults: 2, totalPages: 1, results: [chartBook, other] }
    vi.mocked(readDoubanBookChart).mockResolvedValue(page)
    vi.mocked(discoverBooks).mockResolvedValueOnce(page)
    vi.mocked(listLibraryBooks).mockResolvedValueOnce([
      { ...chartBook, subjects: [], formats: ['ebook'], progress: [], addedAt: '2026-12-14T00:00:00Z' },
    ])

    const { shelves: result } = await getBookDiscover(deps, 'reader', 'zh-CN')
    expect(result.trending).toEqual([chartBook, other])
    const marked = [
      { ...chartBook, held: true },
      { ...other, held: false },
    ]
    expect(result['douban-new']).toEqual(marked)
    expect(result['douban-top250']).toEqual(marked)
  })

  it('keeps AirMeta busy errors visible to the whole Discover request', async () => {
    const deps = shelves()
    vi.mocked(discoverBooks).mockRejectedValueOnce(new MetadataBusyError(30))
    await expect(getBookDiscover(deps, 'reader')).rejects.toMatchObject({ retryAfterSeconds: 30 })
  })
})
