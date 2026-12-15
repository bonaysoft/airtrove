import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { type CatalogKey, movieKey } from '@server/modules/library'
import { createMemorySiteSettings } from '@server/modules/platform'
import { memoryItemCards } from '@server/test-support/item-cards'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { catalogItemId, memoryCatalog, memoryMemberState } from '@server/test-support/memory-music'
import { describe, expect, it, vi } from 'vitest'
import type { MarkedWork } from '../ports'
import type { ShelfDeps as Deps } from './deps'
import {
  deleteLibraryState,
  listLibrary,
  listLibraryStates,
  savedReadingCard,
  saveLibraryState,
  setWatchedState,
} from './member-state'

const ALBUM = 'airmeta:album:mb-89ad4ac3-39f7-470e-963a-56509c546377'
const BOOK = 'airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59'
const SONG = 'airmeta:song:am-01a27b53-b461-7caa-a89c-92572d2c3d23'

function work(input: Partial<MarkedWork> & Pick<MarkedWork, 'itemId' | 'type' | 'mediaKey'>): MarkedWork {
  return {
    title: input.mediaKey,
    year: null,
    posterPath: null,
    tmdbId: null,
    creators: [],
    details: {},
    communityRating: null,
    held: false,
    favoritedAt: null,
    playedAt: null,
    updatedAt: 0,
    ...input,
  }
}

describe('library pages', () => {
  it('lists a saved book with its own card, without resolving a metadata source', async () => {
    const itemId = 'book-item'
    const memberState = memoryMemberState([
      work({ itemId, type: 'Book', mediaKey: BOOK, title: 'Matilda', creators: ['Roald Dahl'], year: 1988 }),
    ])
    memberState.mark('member', itemId, { favoritedAt: Date.parse('2026-12-01T00:00:00.000Z') })
    const findEnabled = vi.fn(async () => null)
    const deps = {
      memberStateRepo: memberState.repo,
      mediaSourcesRepo: { findEnabled },
      defer: () => {},
      mediaKinds: testMediaKinds,
    } as unknown as Deps

    await expect(listLibrary(deps, 'member', { kind: 'book', page: 1, pageSize: 100 })).resolves.toMatchObject({
      items: [
        {
          kind: 'book',
          mediaKey: BOOK,
          libraryItemId: itemId,
          title: 'Matilda',
          creators: ['Roald Dahl'],
          releaseYear: '1988',
          savedAt: '2026-12-01T00:00:00.000Z',
          held: false,
        },
      ],
      totalResults: 1,
      totalPages: 1,
    })
    expect(findEnabled).not.toHaveBeenCalled()
  })

  it('gives a saved book the card its item keeps, with its authors, reading no source', async () => {
    const itemId = 'book-item'
    const details = {
      creators: ['Roald Dahl'],
      authorRefs: [{ name: 'Roald Dahl', id: 'ol-OL34184A' }],
      posterPath: 'https://covers.test/matilda.jpg',
    }
    const memberState = memoryMemberState([
      work({ itemId, type: 'Book', mediaKey: BOOK, title: 'Matilda', year: 1988, details }),
    ])
    const savedAt = Date.parse('2026-12-01T00:00:00.000Z')
    memberState.mark('member', itemId, { favoritedAt: savedAt })
    const deps = {
      memberStateRepo: memberState.repo,
      itemCards: memoryItemCards([], { [BOOK]: { title: 'Matilda', year: 1988, details } }),
      bookLibraryRepo: { listFiles: vi.fn(async () => []) },
      mediaKinds: testMediaKinds,
    } as unknown as Deps
    const card = {
      kind: 'book',
      title: 'Matilda',
      coverUrl: 'https://covers.test/matilda.jpg',
      authors: ['Roald Dahl'],
      authorRefs: details.authorRefs,
      authorIds: ['ol-OL34184A'],
      firstPublishYear: 1988,
    }

    const { items: states, total } = await listLibraryStates(deps, 'member', { page: 1, pageSize: 200 })
    expect(total).toBe(1)
    expect(states).toMatchObject([{ kind: 'book', mediaKey: BOOK, readingCard: card }])
    const state = { ...states[0], tmdbId: null }
    await expect(savedReadingCard(deps, state)).resolves.toEqual(card)
    await expect(savedReadingCard(deps, { ...state, savedAt: null })).resolves.toBeUndefined()
    await expect(savedReadingCard({ ...deps, itemCards: memoryItemCards() } as Deps, state)).resolves.toBeUndefined()
  })

  it('lists saved films and series from their items, reading no source per entry', async () => {
    const summary = vi.fn()
    const details = vi.fn()
    const findEnabled = vi.fn(async () => null)
    const memberState = memoryMemberState(
      Array.from({ length: 30 }, (_, index) =>
        work({
          itemId: catalogItemId(movieKey(index + 1)),
          type: index % 2 ? 'Series' : 'Movie',
          mediaKey: `tmdb:${index % 2 ? 'tv' : 'movie'}:${index + 1}`,
          title: `Title ${index + 1}`,
          tmdbId: index + 1,
          year: 2020,
          posterPath: '/poster.jpg',
          communityRating: 7.5,
          details: {
            overview: 'An overview',
            genres: ['Drama'],
            posterPath: '/poster.jpg',
            backdropPath: '/backdrop.jpg',
            logoPath: '/logo.png',
          },
        }),
      ),
    )
    for (let index = 1; index <= 30; index += 1) {
      memberState.mark('user-1', catalogItemId(movieKey(index)), { favoritedAt: Date.parse('2026-12-01T00:00:00Z') })
    }
    const deps = {
      memberStateRepo: memberState.repo,
      mediaSourcesRepo: { findEnabled },
      mediaProvider: { summary, details },
      mediaKinds: testMediaKinds,
    } as unknown as Deps

    const page = await listLibrary(deps, 'user-1', { kind: 'all', status: 'all', page: 1, pageSize: 50 })
    expect(page.totalResults).toBe(30)
    expect(page.items[0]).toMatchObject({
      title: expect.stringMatching(/^Title /),
      overview: 'An overview',
      genres: ['Drama'],
      rating: 7.5,
      releaseYear: '2020',
      posterUrl: 'https://image.tmdb.org/t/p/w342/poster.jpg',
      backdropUrl: 'https://image.tmdb.org/t/p/w1280/backdrop.jpg',
    })
    expect(summary).not.toHaveBeenCalled()
    expect(details).not.toHaveBeenCalled()
    expect(findEnabled).not.toHaveBeenCalled()
  })
})

describe('library resource state identity', () => {
  it('rejects malformed media keys at the state boundary', async () => {
    await expect(saveLibraryState(emptyDeps(), 'user-1', { kind: 'book', mediaKey: 'not-a-key' })).rejects.toThrow(
      'Invalid library media key',
    )
  })

  it('rejects media keys that do not match the supplied library kind', async () => {
    await expect(
      setWatchedState(emptyDeps(), 'user-1', { kind: 'book', mediaKey: 'tmdb:movie:550' }, true),
    ).rejects.toThrow('Library kind does not match media key')
  })

  it('saves a book as a Favourite on its item, made from the card its page read', async () => {
    const { deps, memberState, described } = markDeps()

    const state = await saveLibraryState(deps, 'user-1', { kind: 'book', mediaKey: BOOK }, '2026-12-01T00:00:00.000Z', {
      readingPreview: { title: 'Matilda', coverUrl: null },
    })

    expect(state).toMatchObject({ mediaKey: BOOK, kind: 'book', tmdbId: null, savedAt: '2026-12-01T00:00:00.000Z' })
    expect(described.at(-1)?.items.at(-1)).toMatchObject({ card: { title: 'Matilda' } })
    const itemId = catalogItemId(testMediaKinds.book.library.itemKey(BOOK) as CatalogKey)
    expect(memberState.marks.get('user-1')?.get(itemId)).toMatchObject({
      favoritedAt: Date.parse('2026-12-01T00:00:00.000Z'),
      playedAt: null,
    })
  })

  it('keeps the TMDB id of a film saved by its media key, and the first save time', async () => {
    const { deps, memberState } = markDeps([movieKey(550)])

    const first = await saveLibraryState(deps, 'user-1', { kind: 'movie', mediaKey: 'tmdb:movie:550' }, undefined, {
      prefetch: false,
    })
    const again = await saveLibraryState(deps, 'user-1', { kind: 'movie', mediaKey: 'tmdb:movie:550' }, undefined, {
      prefetch: false,
    })

    expect(first).toMatchObject({ mediaKey: 'tmdb:movie:550', kind: 'movie', tmdbId: 550 })
    expect(again.savedAt).toBe(first.savedAt)
    expect(memberState.marks.get('user-1')?.size).toBe(1)
  })

  it('keeps the card of a film saved for the first time on its item, read once', async () => {
    const { deps, described } = markDeps()
    const details = vi.fn(async () => ({
      kind: 'movie',
      title: 'Fight Club',
      originalTitle: 'Fight Club',
      overview: '',
      genres: ['Drama'],
      releaseYear: '1999',
      rating: 8.4,
      runtime: '2h 19m',
      posterUrl: '/fight.jpg',
      releaseInfo: { releaseDate: '1999-10-15', certification: null },
      ids: {},
    }))
    const withSource = {
      ...deps,
      mediaProvider: {
        details,
        titleFacts: async () => ({ collectionId: null }),
        schedule: async () => ({ releases: [{ date: '1999-10-15', release: 'theatrical' }], episodes: [] }),
      },
      mediaKinds: testMediaKinds,
    } as unknown as Deps

    await saveLibraryState(withSource, 'user-1', { kind: 'movie', mediaKey: 'tmdb:movie:550' })
    await saveLibraryState(withSource, 'user-2', { kind: 'movie', mediaKey: 'tmdb:movie:550' })

    expect(details).toHaveBeenCalledOnce()
    expect(described[0].items[0]).toMatchObject({
      key: movieKey(550),
      fresh: true,
      card: {
        title: 'Fight Club',
        year: 1999,
        premiereDate: '1999-10-15',
        details: { posterPath: '/fight.jpg', releases: [{ date: '1999-10-15', release: 'theatrical' }] },
      },
    })
  })

  it('unsaves an album by media key, and has nothing to remove for an album never marked', async () => {
    const albumKey = testMediaKinds.music.library.itemKey(ALBUM) as CatalogKey
    const { deps, memberState } = markDeps([albumKey])
    memberState.mark('user-1', catalogItemId(albumKey), { favoritedAt: 1 })

    await expect(deleteLibraryState(deps, 'user-1', { kind: 'music', mediaKey: ALBUM })).resolves.toBe(true)
    expect(memberState.marks.get('user-1')?.get(catalogItemId(albumKey))?.favoritedAt).toBeNull()
    await expect(
      deleteLibraryState(deps, 'user-1', {
        kind: 'music',
        mediaKey: 'airmeta:album:mb-00000000-0000-4000-8000-000000000000',
      }),
    ).resolves.toBe(false)
  })

  it('likes a song as a favorite once, and unlikes it [spec: music/library/liked-songs-are-favorites]', async () => {
    const songKey = testMediaKinds.music.library.itemKey(SONG) as CatalogKey
    const { deps, memberState } = markDeps([songKey])
    const itemId = catalogItemId(songKey)

    const first = await saveLibraryState(deps, 'user-1', { kind: 'music', mediaKey: SONG })
    const again = await saveLibraryState(deps, 'user-1', { kind: 'music', mediaKey: SONG })
    expect(again.savedAt).toBe(first.savedAt)
    expect(memberState.marks.get('user-1')?.get(itemId)?.favoritedAt).toBe(Date.parse(first.savedAt as string))

    await expect(deleteLibraryState(deps, 'user-1', { kind: 'music', mediaKey: SONG })).resolves.toBe(true)
    expect(memberState.marks.get('user-1')?.get(itemId)?.favoritedAt).toBeNull()
    await expect(deleteLibraryState(deps, 'user-1', { kind: 'music', mediaKey: SONG })).resolves.toBe(false)
  })
})

function emptyDeps(): Deps {
  return {} as never as Deps
}

function markDeps(known: CatalogKey[] = []) {
  const { catalog, described } = memoryCatalog(known)
  const memberState = memoryMemberState()
  const deps = {
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: { baseUrl: () => 'https://airmeta.test/api/mirrors/tmdb', providers: async () => ['tmdb'] },
    libraryCatalog: catalog,
    memberStateRepo: memberState.repo,
    playStateRepo: memberState.playStates,
    mediaKinds: testMediaKinds,
  } as unknown as Deps
  return { deps, memberState, described }
}
