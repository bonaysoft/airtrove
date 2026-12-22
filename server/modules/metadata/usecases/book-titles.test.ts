import { bookWork } from '@server/test-support/composed-books'
import { describe, expect, it } from 'vitest'
import { readOtherBookTitles } from './book-titles'
import { getBook } from './books'

const BOOK_ID = '01a29bea-7650-7200-9694-f2b53cdfee8a'
const BOOK_KEY = `airmeta:book:${BOOK_ID}`

const edition = (key: string, title: string, language: string | null) => ({
  key,
  title,
  year: null,
  isbn13: null,
  language,
})

const copies = (count: number, title: string, language: string | null) =>
  Array.from({ length: count }, (_, index) => edition(`${title}-${index}`, title, language))

const weiChengEditions = () => copies(2, 'Wei cheng', 'chi')

const work = (overrides: Parameters<typeof bookWork>[0] = {}) =>
  bookWork({ requestedId: BOOK_ID, airmetaId: BOOK_ID, ...overrides })

function fixture(answer: (params: URLSearchParams) => ReturnType<typeof bookWork>) {
  const calls: Array<{ kind: string; path: string; params: URLSearchParams }> = []
  const deps = {
    composedBooks: {
      read: async (kind: string, path: string, params: URLSearchParams) => {
        calls.push({ kind, path, params: new URLSearchParams(params) })
        return answer(new URLSearchParams(params))
      },
    },
  } as unknown as Parameters<typeof getBook>[0]
  return { deps, calls }
}

async function loaded(overrides: Parameters<typeof bookWork>[0]) {
  const { deps, calls } = fixture(() => work(overrides))
  const book = await getBook(deps, BOOK_KEY)
  calls.length = 0
  return { deps, calls, book }
}

describe('reading the other titles of a romanized book', () => {
  it('reads the book again in Chinese when it has no title in its own script', async () => {
    const { deps, calls } = fixture((params) =>
      work({
        title: 'Wei cheng',
        localizedTitle: params.get('lang') === 'zh' ? '围城' : null,
        editions: weiChengEditions(),
      }),
    )
    const book = await getBook(deps, BOOK_KEY)
    calls.length = 0

    expect(await readOtherBookTitles(deps, book)).toEqual({ language: 'chi', native: ['围城'], english: [] })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ kind: 'work', params: expect.any(URLSearchParams) })
    expect(calls[0]?.params.toString()).toBe('lang=zh')
  })

  it('keeps going when that read fails or answers no localized title', async () => {
    const { deps, calls } = fixture(() => work({ title: 'Wei cheng', editions: weiChengEditions() }))
    const book = await getBook(deps, BOOK_KEY)
    calls.length = 0

    expect(await readOtherBookTitles(deps, book)).toEqual({ language: 'chi', native: [], english: [] })
    expect(calls).toHaveLength(1)

    const failing = {
      ...deps,
      composedBooks: {
        read: async () => {
          throw new Error('busy')
        },
      },
    } as unknown as Parameters<typeof getBook>[0]
    expect(await readOtherBookTitles(failing, book)).toEqual({ language: 'chi', native: [], english: [] })
  })

  it('makes no extra read when the book already has a native title or is not romanized', async () => {
    const cases = [
      {
        overrides: {
          title: 'Hong lou meng',
          originalTitle: 'Hong lou meng',
          editions: [
            ...copies(5, '紅樓夢', 'chi'),
            ...copies(40, 'Hong lou meng', 'chi'),
            ...copies(2, 'Dream of the red chamber', 'eng'),
            ...copies(2, 'The dream of the red chamber', 'eng'),
          ],
        },
        expected: {
          language: 'chi',
          native: ['紅樓夢'],
          english: ['Dream of the red chamber', 'The dream of the red chamber'],
        },
      },
      {
        overrides: {
          title: 'War and Peace',
          editions: [...copies(10, 'War and Peace', 'eng'), ...copies(3, 'Guerra y Paz', 'spa')],
        },
        expected: null,
      },
      {
        overrides: {
          title: 'Kokoro',
          editions: [
            ...copies(16, 'Kokoro', 'jpn'),
            ...copies(14, 'Kokoro', 'eng'),
            ...copies(1, "Soseki Natsume's Kokoro : the Manga Edition", 'eng'),
          ],
        },
        expected: { language: 'jpn', native: [], english: [] },
      },
    ]
    for (const { overrides, expected } of cases) {
      const { deps, calls, book } = await loaded(overrides)
      expect(await readOtherBookTitles(deps, book)).toEqual(expected)
      expect(calls).toEqual([])
    }
  })
})
