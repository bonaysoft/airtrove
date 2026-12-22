import { bookKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { getBook } from '@server/modules/metadata/usecases/books'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { BookDetails } from '@shared/types/metadata'
import { describe, expect, it, vi } from 'vitest'
import type { RequestRecord } from '../../ports'
import type { Deps } from '../deps'
import type { FulfilmentRun } from './kind'

const book = testMediaKinds.book

const DUNE = 'airmeta:book:ol-OL893415W'

vi.mock('@server/modules/metadata/usecases/books', () => ({
  getBook: vi.fn(async () => ({
    mediaKey: DUNE,
    title: 'Dune',
    authors: ['Frank Herbert'],
    firstPublishYear: 1965,
    coverUrl: 'https://covers.test/dune.jpg',
    description: null,
    subjects: [],
    aliases: [],
    names: [{ value: '沙丘' }],
  })),
}))

describe('book requests [spec: books/requests/get-whole]', () => {
  it('asks for a book only Douban Book knows at its AirMeta address', async () => {
    const doubanOnly = 'airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59'
    vi.mocked(getBook).mockResolvedValueOnce({
      mediaKey: doubanOnly,
      title: '1984',
      authors: ['乔治·奥威尔'],
      languages: [],
      firstPublishYear: 2010,
      coverUrl: null,
      isbnCandidates: ['9787530210291'],
      editionKeys: [],
      aliases: [],
      description: null,
      subjects: [],
      covers: [],
      workKey: null,
      editionKey: null,
      editions: [],
      degraded: true,
    } as BookDetails)
    const libraryCatalog = createMemoryLibraryCatalog()
    const deps = { libraryCatalog } as unknown as Deps
    const whole = await book.request.describeRequested(deps, { mediaKey: doubanOnly })
    expect((await libraryCatalog.views([whole])).get(whole)).toMatchObject({
      type: 'Book',
      mediaKey: doubanOnly,
      title: '1984',
      year: '2010',
      creators: ['乔治·奥威尔'],
    })
  })

  it('asks for a book whole by its ebook item, and an audiobook by its own, read once', async () => {
    const libraryCatalog = createMemoryLibraryCatalog()
    const deps = { libraryCatalog } as unknown as Deps
    const whole = await book.request.describeRequested(deps, { mediaKey: DUNE })
    expect((await libraryCatalog.views([whole])).get(whole)).toMatchObject({
      type: 'Book',
      mediaKey: DUNE,
      title: 'Dune',
      year: '1965',
      imageUrl: 'https://covers.test/dune.jpg',
      creators: ['Frank Herbert'],
    })
    expect(await book.request.describeRequested(deps, { mediaKey: DUNE })).toBe(whole)
    const audiobook = await book.request.describeRequested(deps, { mediaKey: DUNE, bookFormat: 'audiobook' })
    expect((await libraryCatalog.views([audiobook])).get(audiobook)?.type).toBe('AudioBook')
    await expect(book.request.describeRequested(deps, { mediaKey: 'tmdb:movie:1' })).rejects.toThrow(
      'cannot be requested',
    )
  })

  it('looks again later for the format a completed book lacks while no release has it', async () => {
    const libraryCatalog = createMemoryLibraryCatalog()
    await libraryCatalog.hold(bookKey(DUNE, 'ebook') as never)
    const now = Date.parse('2026-12-02T00:00:00Z')
    const note = vi.fn(async () => undefined)
    const search = vi.fn(async () => ({ outcome: { choice: null, answered: true, releases: [] } }))
    const run = {
      deps: { libraryCatalog } as unknown as Deps,
      request: { mediaKey: DUNE, itemType: 'Book', status: 'completed' } as RequestRecord,
      rules: DEFAULT_FULFILMENT_RULES,
      now,
      interval: 1000,
      downloads: async () => [{ status: 'completed', completedAt: new Date(now - 1000).toISOString() }],
      search,
      note,
    } as unknown as FulfilmentRun
    expect(await book.request.followUp(run)).toEqual({ kind: 'skipped' })
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          kind: 'book',
          bookFormat: 'audiobook',
          subject: expect.objectContaining({ titles: ['Dune', '沙丘'] }),
        }),
      }),
    )
    expect(note).toHaveBeenCalledWith(expect.objectContaining({ nextSearchAt: now + 1000 }))
  })
})
