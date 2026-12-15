import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { multiSearch, musicSearch } from './music-search'

const input = { q: 'Artist', page: 1, pageSize: 20 }

describe('composed music search', () => {
  it('searches all three catalogues without reading the provider connection', async () => {
    const composedMusicSearch = { albums: vi.fn(), artists: vi.fn(), songs: vi.fn() }
    const findEnabled = vi.fn()
    const deps = { composedMusicSearch, mediaSourcesRepo: { findEnabled } } as unknown as Deps
    const options = { signal: new AbortController().signal }
    const search = musicSearch(deps, options)
    await search.albums(input)
    await search.artists('Artist')
    await search.songs('Song')
    expect(composedMusicSearch.albums).toHaveBeenCalledExactlyOnceWith(input, options)
    expect(composedMusicSearch.artists).toHaveBeenCalledExactlyOnceWith('Artist', options)
    expect(composedMusicSearch.songs).toHaveBeenCalledExactlyOnceWith('Song', options)
    expect(findEnabled).not.toHaveBeenCalled()
  })
})

describe('composed multi search', () => {
  const workBook = {
    airmetaId: 'ol-OL1W',
    work: 'OL1W',
    title: 'Dune',
    localizedTitle: null,
    authors: [{ airmetaId: 'ol-OL1A', id: 'OL1A', name: 'Frank Herbert' }],
    languages: ['eng'],
    firstPublishYear: 1965,
    coverUrl: 'https://covers.test/dune.jpg',
    isbns13: ['9780441172719'],
  }
  const doubanBook = {
    airmetaId: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
    work: null,
    doubanId: '1007305',
    title: '沙丘',
    localizedTitle: null,
    authors: [{ airmetaId: null, id: null, doubanId: '123', name: '弗兰克·赫伯特' }],
    languages: ['chi'],
    firstPublishYear: 2006,
    coverUrl: 'https://img1.doubanio.com/view/subject/l/public/s1.jpg',
    isbns13: ['9787539923895'],
  }

  it('reads the composed search as asked and keeps every book it answers with', async () => {
    const search = vi.fn().mockResolvedValueOnce({
      albums: { items: [], degraded: false },
      artists: { items: [], degraded: false },
      songs: { items: [], degraded: false },
      books: {
        items: [workBook, doubanBook],
        pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
        degraded: true,
      },
      degraded: true,
    })
    const deps = { composedMultiSearch: { search } } as unknown as Deps
    const options = { signal: new AbortController().signal }
    const result = await multiSearch(deps, { q: '沙丘', pageSize: 20, language: 'zh-CN' }, options)
    expect(search).toHaveBeenCalledExactlyOnceWith({ q: '沙丘', pageSize: 20, language: 'zh-CN' }, options)
    expect(result.books.degraded).toBe(true)
    expect(result.books.items).toMatchObject([
      { mediaKey: 'airmeta:book:ol-OL1W', authorRefs: [{ id: 'ol-OL1A', name: 'Frank Herbert' }] },
      {
        mediaKey: 'airmeta:book:am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
        coverUrl: '/api/book-covers/douban?url=https%3A%2F%2Fimg1.doubanio.com%2Fview%2Fsubject%2Fl%2Fpublic%2Fs1.jpg',
      },
    ])
  })

  it('requires composedMultiSearch on deps', async () => {
    await expect(multiSearch({} as unknown as Deps, { q: 'dune', pageSize: 20 })).rejects.toThrow(
      'Multi search requires the composed AirMeta search.',
    )
  })
})
