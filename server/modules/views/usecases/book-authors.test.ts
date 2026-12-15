import { createAirMetaBooks } from '@server/modules/metadata/gateways/airmeta-books'
import { listLibraryBooks } from '@server/modules/shelf'
import { bookWork } from '@server/test-support/composed-books'
import { describe, expect, it, vi } from 'vitest'
import { listRelatedBookWorks } from './book-authors'
import { heldBooksByAuthor } from './composed-pages'
import type { Deps } from './deps'

function fixture(body: unknown) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(body))
  const deps = {
    composedBooks: createAirMetaBooks('https://airmeta.test', fetcher),
    metadataCloud: {
      providers: async () => ['doubanbook'],
      baseUrl: () => 'https://airmeta.test/api/mirrors/doubanbook',
    },
  } as unknown as Deps
  return { deps, fetcher }
}

vi.mock('@server/modules/shelf', async (original) => ({
  ...(await original<typeof import('@server/modules/shelf')>()),
  listLibraryBooks: async () => [
    { mediaKey: 'one', authorIds: ['ol-OL1A'], authors: ['Author'] },
    { mediaKey: 'two', authorRefs: [{ id: 'ol-OL1A', name: 'Author' }], authors: ['Author'] },
    { mediaKey: 'three', authors: ['Author'] },
  ],
}))

describe('composed authors', () => {
  it('marks related works held by the drive in the same response', async () => {
    const { deps, fetcher } = fixture({
      items: [bookWork(), bookWork({ airmetaId: 'ol-OL2W', work: 'OL2W' })],
      pagination: { page: 1, pageSize: 12, total: 2, totalPages: 1 },
    })
    deps.bookLibraryRepo = { listFiles: async () => [{ book: { bookKey: 'airmeta:book:ol-OL1W' } }] } as never
    expect((await listRelatedBookWorks(deps, 'ol-OL1A', 1, 12)).results.map(({ held }) => held)).toEqual([true, false])
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('matches held author credits with zero public reads', async () => {
    const { deps, fetcher } = fixture(null)
    expect(heldBooksByAuthor(await listLibraryBooks(deps, 'user'), 'ol-OL1A').map(({ mediaKey }) => mediaKey)).toEqual([
      'one',
      'two',
    ])
    expect(fetcher).not.toHaveBeenCalled()
  })
})
