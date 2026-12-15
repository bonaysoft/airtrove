import { BookProviderError } from '@server/modules/metadata'
import { describe, expect, it, vi } from 'vitest'
import { readAuthorWorks } from './author-follows'
import type { Deps } from './deps'

interface Work {
  airmetaId: string | null
  title: string
  year: number | null
}

const work = (airmetaId: string | null, title: string, year: number | null): Work => ({ airmetaId, title, year })

function fixture(works: Work[]) {
  const state = { works }
  const read = vi.fn(async (_kind: string, _path: string, params: URLSearchParams) => {
    const page = Number(params.get('page'))
    const pageSize = Number(params.get('pageSize'))
    const items = state.works.slice((page - 1) * pageSize, page * pageSize)
    return {
      items: items.map((item) => ({
        airmetaId: item.airmetaId,
        work: item.airmetaId?.startsWith('ol-') ? item.airmetaId.slice(3) : null,
        title: item.title,
        localizedTitle: null,
        firstPublishYear: item.year,
        coverUrl: null,
        isbns13: [],
      })),
      pagination: {
        page,
        pageSize,
        total: state.works.length,
        totalPages: Math.max(1, Math.ceil(state.works.length / pageSize)),
      },
    }
  })
  const deps = { composedBooks: { read } } as unknown as Deps
  return { deps, state, read }
}

const paths = (read: ReturnType<typeof fixture>['read']) =>
  read.mock.calls.map(([, path, params]) => `${path}?${params.get('page')}/${params.get('pageSize')}`)

describe("a followed author's works [spec: follows/author-new-books]", () => {
  it('reads an AirMeta author’s works newest first, a few pages for new works and more for every work', async () => {
    const works = Array.from({ length: 260 }, (_, index) => work(`ol-OL${index}W`, `Work ${index}`, 2026 - index))
    const f = fixture(works)

    const recent = await readAuthorWorks(f.deps, 'ol-OL31353A', 'new')
    expect(recent).toHaveLength(100)
    expect(recent?.[0]?.mediaKey).toBe('airmeta:book:ol-OL0W')
    expect(paths(f.read)).toEqual(['authors/ol-OL31353A/works?1/50', 'authors/ol-OL31353A/works?2/50'])
    expect(f.read.mock.calls[0]?.[2].get('orderBy')).toBe('firstPublishYear desc')

    f.read.mockClear()
    expect(await readAuthorWorks(f.deps, 'ol-OL31353A', 'all')).toHaveLength(250)
    expect(f.read).toHaveBeenCalledTimes(5)

    f.state.works = works.slice(0, 3)
    f.read.mockClear()
    expect((await readAuthorWorks(f.deps, 'ol-OL31353A', 'all'))?.map((item) => item.title)).toEqual([
      'Work 0',
      'Work 1',
      'Work 2',
    ])
    expect(f.read).toHaveBeenCalledTimes(1)
  })

  it('reads a Douban author’s books under their AirMeta ids, and leaves out a book AirMeta has no id for', async () => {
    const f = fixture([
      work('am-01a27b62-2861-7b2e-8a1a-56b8e800b5bc', '乡村教师', 2026),
      work(null, 'Unnamed', 2010),
      work('am-01a27b62-3357-7afc-a8f4-40381b5ded59', '1984', 2008),
    ])

    const read = await readAuthorWorks(f.deps, 'am-01a27b62-0000-7000-8000-000000000001', 'all')

    expect(paths(f.read)).toEqual(['authors/am-01a27b62-0000-7000-8000-000000000001/works?1/50'])
    expect(read?.map((item) => item.mediaKey)).toEqual([
      'airmeta:book:am-01a27b62-2861-7b2e-8a1a-56b8e800b5bc',
      'airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59',
    ])
    await expect(readAuthorWorks(f.deps, 'not an author', 'new')).rejects.toBeInstanceOf(BookProviderError)
  })
})
