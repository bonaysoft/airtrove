import { MetadataBusyError, UpstreamNotFoundError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import { createMemoryLeases } from '@server/modules/platform/testing'
import { bookWork } from '@server/test-support/composed-books'
import { memoryItemCards } from '@server/test-support/item-cards'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { memoryMemberState } from '@server/test-support/memory-music'
import { describe, expect, it, vi } from 'vitest'
import { artistKey, bookKey, type CatalogKey, movieKey } from '../domain/item-keys'
import type { DueItem, UnreferencedItem } from '../ports'
import { createMemoryLibraryCatalog } from '../testing'
import type { LibraryDeps as Deps } from './deps'
import { describeTitleSoon, listUnneededWorks, refreshItemCards, refreshTitleSoon, removeWorks } from './item-refresh'
import { titleCard, titleCards } from './title-cards'

const window = { before: 1_000, dailyBefore: 2_000 }

function depsWith(overrides: Record<string, unknown> = {}) {
  const jobs: Array<() => Promise<void>> = []
  const itemCards = {
    ...memoryItemCards([{ kind: 'tv', id: 7, title: 'Severance', posterUrl: '/severance.jpg' }]),
    listDue: vi.fn(async (): Promise<DueItem[]> => []),
    deferRefresh: vi.fn(async () => {}),
    listUnreferenced: vi.fn(
      async (_createdBefore: number, _limit: number, _after?: unknown) => [] as UnreferencedItem[],
    ),
    remove: vi.fn(async () => {}),
  }
  const mediaProvider = {
    summary: vi.fn(async () => ({ id: 1, kind: 'movie', title: 'Read once' })),
    details: vi.fn(async () => ({ kind: 'movie', title: 'Film', releaseYear: '2026', rating: null, ids: {} })),
    titleFacts: vi.fn(async () => ({ collectionId: null })),
    schedule: vi.fn(async () => ({ releases: [{ date: '2026-12-18', release: 'digital' }], episodes: [] })),
  }
  const libraryCatalog = {
    knows: vi.fn(async () => false),
    describe: vi.fn(async () => ['item']),
    refreshCard: vi.fn(async () => true),
  }
  const deps = {
    siteSettings: createMemorySiteSettings(),
    leases: createMemoryLeases(),
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: { baseUrl: () => 'https://airmeta.test/api/mirrors/tmdb', providers: async () => ['tmdb'] },
    defer: (job: () => Promise<void>) => jobs.push(job),
    itemCards,
    mediaProvider,
    libraryCatalog,
    bookProvider: { details: vi.fn() },
    composedBooks: { read: vi.fn(async () => null) },
    ...overrides,
    mediaKinds: testMediaKinds,
  } as unknown as Deps
  return { deps, jobs, itemCards, mediaProvider, libraryCatalog }
}

describe('cards on items', () => {
  it('lists the cards of known titles from D1 and leaves out the rest, reading no source', async () => {
    const { deps, mediaProvider } = depsWith()
    const cards = await titleCards(deps, [
      { kind: 'tv', tmdbId: 7 },
      { kind: 'movie', tmdbId: 8 },
    ])
    expect([...cards.keys()]).toEqual(['tmdb:tv:7'])
    expect(cards.get('tmdb:tv:7')).toMatchObject({
      title: 'Severance',
      posterUrl: 'https://image.tmdb.org/t/p/w342/severance.jpg',
    })
    expect(await titleCards(deps, [])).toEqual(new Map())
    expect(mediaProvider.summary).not.toHaveBeenCalled()
  })

  it("reads one title's card from its item, and reads no source for a title the catalog lacks", async () => {
    const { deps, mediaProvider } = depsWith()
    await expect(titleCard(deps, { kind: 'tv', tmdbId: 7 })).resolves.toMatchObject({ title: 'Severance' })
    await expect(titleCard(deps, { kind: 'movie', tmdbId: 1 })).rejects.toThrow('tmdb:movie:1 is not in the catalog.')
    expect(mediaProvider.summary).not.toHaveBeenCalled()
  })
})

describe('the card refresher', () => {
  it('backs off a failed portrait read against the daily cutoff', async () => {
    const id = '01a27b53-b461-7caa-a89c-92572d2c3d23'
    const artist = vi.fn(async () => ({ photoUrl: null, degraded: true }))
    const { deps, itemCards } = depsWith({ musicDetail: { artist } })
    itemCards.listDue.mockResolvedValueOnce([
      { itemId: 'artist', key: artistKey(id), mediaKey: `airmeta:artist:${id}`, refreshedAt: null, retryArtwork: true },
    ])
    await expect(refreshItemCards(deps, window, 10)).resolves.toEqual({ refreshed: 0, failed: 1, due: 1 })
    expect(artist).toHaveBeenCalledOnce()
    expect(itemCards.deferRefresh).toHaveBeenCalledWith('artist', window.dailyBefore + 3_600_000)
  })

  it('puts a work the source does not have off for a day', async () => {
    const { deps, itemCards, mediaProvider } = depsWith()
    itemCards.listDue.mockResolvedValueOnce([
      { itemId: 'gone', key: movieKey(9), mediaKey: 'tmdb:movie:9', refreshedAt: null },
    ])
    mediaProvider.details.mockRejectedValueOnce(new UpstreamNotFoundError('gone'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(refreshItemCards(deps, window, 10)).resolves.toEqual({ refreshed: 0, failed: 1, due: 1 })
    expect(itemCards.deferRefresh).toHaveBeenCalledWith('gone', window.before + 86_400_000)
    warn.mockRestore()
  })

  it('reads a book again through its kind', async () => {
    const read = vi.fn(async () => bookWork({ airmetaId: 'ol-OL1W', title: 'Matilda' }))
    const { deps, itemCards, libraryCatalog } = depsWith({ composedBooks: { read } })
    const key = bookKey('airmeta:book:ol-OL1W', 'ebook')
    if (!key) throw new Error('No book key')
    itemCards.listDue.mockResolvedValueOnce([
      { itemId: 'book', key, mediaKey: 'airmeta:book:ol-OL1W', refreshedAt: null },
    ])
    await expect(refreshItemCards(deps, window, 10)).resolves.toEqual({ refreshed: 1, failed: 0, due: 1 })
    expect(read).toHaveBeenCalledWith('work', 'works/ol-OL1W', expect.anything(), undefined)
    expect(libraryCatalog.refreshCard).toHaveBeenCalledWith(key, expect.objectContaining({ externalIds: [] }))
  })

  it('reads a series a member just followed in the background, and nothing for a film', async () => {
    const { deps, jobs, itemCards } = depsWith()
    refreshTitleSoon(deps, 'tmdb:movie:1')
    expect(jobs).toHaveLength(0)
    refreshTitleSoon(deps, 'tmdb:tv:7')
    await jobs[0]()
    expect(itemCards.listDue).toHaveBeenCalledWith(expect.objectContaining({ itemIds: ['item-tv-7'] }), 1)
    refreshTitleSoon(deps, 'tmdb:tv:8')
    await jobs[1]()
    expect(itemCards.listDue).toHaveBeenCalledOnce()
  })

  it('leaves a new film whose releases could not be read for the refresher to read again', async () => {
    const { deps, jobs, libraryCatalog, mediaProvider } = depsWith()
    mediaProvider.schedule.mockRejectedValueOnce(new Error('down'))
    describeTitleSoon(deps, 'tmdb:movie:9')
    await jobs[0]()
    expect(libraryCatalog.describe).toHaveBeenCalledWith({
      collection: 'movies',
      items: [expect.objectContaining({ key: movieKey(9), fresh: false })],
    })
    const [[{ items }]] = libraryCatalog.describe.mock.calls as unknown as [[{ items: Array<{ card: object }> }]]
    expect(items[0].card).not.toHaveProperty('details.releases')
  })

  it('makes the item of a title a download was started for, and lets a busy source be', async () => {
    const { deps, jobs, libraryCatalog, mediaProvider } = depsWith()
    describeTitleSoon(deps, 'btih:abc')
    expect(jobs).toHaveLength(0)
    describeTitleSoon(deps, 'tmdb:movie:5')
    await jobs[0]()
    expect(libraryCatalog.describe).toHaveBeenCalledWith({
      collection: 'movies',
      items: [expect.objectContaining({ key: movieKey(5), fresh: true })],
    })
    mediaProvider.details.mockRejectedValueOnce(new MetadataBusyError(60))
    describeTitleSoon(deps, 'tmdb:movie:6')
    await jobs[1]()
    expect(await deps.siteSettings.get('metadata_busy_until')).toBeGreaterThan(Date.now())
    mediaProvider.details.mockRejectedValueOnce(new Error('down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    describeTitleSoon(deps, 'tmdb:movie:7')
    await jobs[2]()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('a book whose AirMeta id changes', () => {
  async function heldBook(key: CatalogKey) {
    const catalog = createMemoryLibraryCatalog()
    const itemId = await catalog.hold(key)
    const shelf = memoryMemberState()
    await shelf.repo.setFavorite('reader', itemId, 1, 1)
    await shelf.repo.savePlace(
      'reader',
      itemId,
      { fileId: 'file-1', location: 'cfi', fraction: 0.5, chapter: null },
      false,
      2,
    )
    return { catalog, itemId, shelf }
  }

  async function refreshOnce(catalog: ReturnType<typeof createMemoryLibraryCatalog>, due: DueItem, airmetaId: string) {
    const read = vi.fn(async () => bookWork({ airmetaId, title: 'The Three-Body Problem' }))
    const { deps, itemCards } = depsWith({ libraryCatalog: catalog, composedBooks: { read } })
    itemCards.listDue.mockResolvedValueOnce([due])
    await expect(refreshItemCards(deps, window, 10)).resolves.toEqual({ refreshed: 1, failed: 0, due: 1 })
    return read
  }

  async function expectSameBook(
    catalog: ReturnType<typeof createMemoryLibraryCatalog>,
    shelf: ReturnType<typeof memoryMemberState>,
    itemId: string,
    mediaKey: string,
  ) {
    expect(await catalog.itemIdsOf([mediaKey])).toEqual(new Map([[mediaKey, [itemId]]]))
    expect(await catalog.holdsItems([itemId])).toEqual([true])
    expect(await shelf.repo.marksOf('reader', [itemId])).toEqual(
      new Map([[itemId, expect.objectContaining({ favoritedAt: 1 })]]),
    )
    expect(await shelf.repo.placesOf('reader', [itemId])).toEqual(
      new Map([[itemId, expect.objectContaining({ fraction: 0.5 })]]),
    )
  }

  it('files the AirMeta id beside a Douban book, keeping its files, saved mark and progress [spec: books/pages/identity-stable]', async () => {
    const key: CatalogKey = { type: 'Book', provider: 'douban-book', externalId: '2567698' }
    const { catalog, itemId, shelf } = await heldBook(key)
    const am = 'am-01a27b62-3357-7afc-a8f4-40381b5ded59'
    const read = await refreshOnce(catalog, { itemId, key, mediaKey: 'doubanbook:book:2567698', refreshedAt: null }, am)
    expect(read).toHaveBeenCalledWith(
      'work',
      `works/${encodeURIComponent('douban:2567698')}`,
      expect.anything(),
      undefined,
    )
    await expectSameBook(catalog, shelf, itemId, `airmeta:book:${am}`)
    expect(catalog.items.get(itemId)?.ids).toEqual([
      { provider: 'douban-book', externalId: '2567698' },
      { provider: 'airmeta-book', externalId: am },
    ])
    expect(catalog.items.get(itemId)?.card.title).toBe('The Three-Body Problem')
  })

  it('adds the id AirMeta merged a book into beside the one it was filed under [spec: books/pages/identity-stable]', async () => {
    const filed = bookKey('airmeta:book:am-01a27b62-0000-7afc-a8f4-40381b5ded59', 'ebook') as CatalogKey
    const { catalog, itemId, shelf } = await heldBook(filed)
    const due = {
      itemId,
      key: filed,
      mediaKey: 'airmeta:book:am-01a27b62-0000-7afc-a8f4-40381b5ded59',
      refreshedAt: null,
    }
    await refreshOnce(catalog, due, 'ol-OL27448W')
    await expectSameBook(catalog, shelf, itemId, 'airmeta:book:ol-OL27448W')
    await expectSameBook(catalog, shelf, itemId, due.mediaKey)
    await refreshOnce(catalog, due, 'ol-OL27448W')
    expect(catalog.items.get(itemId)?.ids).toHaveLength(2)
  })
})

describe('virtual works nothing needs', () => {
  it('lists those made more than a day ago, a page after the last one read', async () => {
    const { deps, itemCards } = depsWith()
    const after = { itemId: 'a', createdAt: 1 }
    await listUnneededWorks(deps, 100_000_000, 50, after)
    expect(itemCards.listUnreferenced).toHaveBeenLastCalledWith(100_000_000 - 86_400_000, 50, after)
  })

  it('removes the works it is told to, and asks nothing of an empty list', async () => {
    const { deps, itemCards } = depsWith()
    await removeWorks(deps, [])
    expect(itemCards.remove).not.toHaveBeenCalled()
    await removeWorks(deps, ['a'])
    expect(itemCards.remove).toHaveBeenCalledWith(['a'])
  })
})

describe('items in memory', () => {
  it('has nothing due, airing or to sweep in a catalog that holds nothing', async () => {
    const empty = memoryItemCards()
    await expect(empty.listDue(window, 10)).resolves.toEqual([])
    await expect(empty.calendar({ movieItemIds: [], seriesItemIds: [], from: '', to: '' })).resolves.toEqual([])
    await expect(empty.listUnreferenced(0, 10)).resolves.toEqual([])
    await expect(empty.bookCards(['isbn:book:1'])).resolves.toEqual(new Map())
  })
})
