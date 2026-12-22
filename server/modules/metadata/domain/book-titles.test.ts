import { describe, expect, it } from 'vitest'
import { otherBookTitles } from './book-titles'

const edition = (title: string | null, language: string | null) => ({
  mediaKey: 'openlibrary:edition:OL1M',
  openLibraryId: 'OL1M',
  title,
  publishYear: null,
  languages: language ? [language] : [],
  isbnCandidates: [],
})

const copies = (count: number, title: string | null, language: string | null) =>
  Array.from({ length: count }, () => edition(title, language))

const hlmEditions = () => [
  ...copies(5, '紅樓夢', 'chi'),
  ...copies(40, 'Hong lou meng', 'chi'),
  ...copies(2, 'Dream of the red chamber', 'eng'),
  ...copies(2, 'The dream of the red chamber', 'eng'),
]

const hlm = (editions = hlmEditions()) => ({
  title: 'Hong lou meng',
  originalTitle: 'Hong lou meng',
  editions,
})

describe('other book titles', () => {
  it('reads the real titles of a book catalogued under a romanized title', () => {
    expect(otherBookTitles(hlm())).toEqual({
      language: 'chi',
      native: ['紅樓夢'],
      english: ['Dream of the red chamber', 'The dream of the red chamber'],
    })
  })

  it('keeps one spelling for editions whose titles differ only in a trailing mark', () => {
    expect(
      otherBookTitles({
        title: 'Xi you ji',
        originalTitle: null,
        editions: [
          ...copies(40, 'Xi you ji', 'chi'),
          ...copies(1, '西游记', 'chi'),
          ...copies(6, 'Journey to the West', 'eng'),
          ...copies(1, 'Journey to the West.', 'eng'),
          ...copies(2, 'Journey to the West', 'chi'),
        ],
      }),
    ).toEqual({ language: 'chi', native: ['西游记'], english: ['Journey to the West'] })
  })

  it('drops a title that only one odd edition carries [spec: requests/loose-edition-title]', () => {
    expect(
      otherBookTitles(hlm([...hlmEditions(), ...copies(1, 'Monkey', 'eng'), ...copies(1, '西遊記', 'chi')])),
    ).toEqual({
      language: 'chi',
      native: ['紅樓夢'],
      english: ['Dream of the red chamber', 'The dream of the red chamber'],
    })
    expect(
      otherBookTitles({
        title: 'Kokoro',
        originalTitle: null,
        editions: [
          ...copies(16, 'Kokoro', 'jpn'),
          ...copies(14, 'Kokoro', 'eng'),
          ...copies(1, "Soseki Natsume's Kokoro : the Manga Edition", 'eng'),
        ],
      }),
    ).toEqual({ language: 'jpn', native: [], english: [] })
  })

  it('never counts parts, sets or compound titles, even carried twice [spec: requests/loose-edition-title]', () => {
    expect(
      otherBookTitles(
        hlm([
          ...hlmEditions(),
          ...copies(2, '紅樓夢 第16冊', 'chi'),
          ...copies(2, '紅樓夢 第一回', 'chi'),
          ...copies(2, '红楼梦 上', 'chi'),
          ...copies(2, 'Romance of the Three Kingdoms, Vol. 2', 'eng'),
          ...copies(2, 'Outlaws of the Marsh (5 Volumes)', 'eng'),
          ...copies(2, 'Red Chamber / Journey to the West', 'eng'),
        ]),
      ),
    ).toEqual({
      language: 'chi',
      native: ['紅樓夢'],
      english: ['Dream of the red chamber', 'The dream of the red chamber'],
    })
  })

  it('returns nothing when the book is not catalogued under a romanized title', () => {
    expect(
      otherBookTitles({
        title: 'War and Peace',
        originalTitle: null,
        editions: [
          ...copies(10, 'War and Peace', 'eng'),
          ...copies(3, 'Guerra y Paz', 'spa'),
          ...copies(1, 'War and Peace', 'chi'),
        ],
      }),
    ).toBeNull()
    expect(
      otherBookTitles({
        title: 'Cien años de soledad',
        originalTitle: null,
        editions: [...copies(6, 'Cien años de soledad', 'spa'), ...copies(9, 'One Hundred Years of Solitude', 'eng')],
      }),
    ).toBeNull()
    expect(
      otherBookTitles({
        title: '三体',
        originalTitle: null,
        editions: [...copies(2, '三体', 'chi'), ...copies(10, 'The Three-Body Problem', 'eng')],
      }),
    ).toBeNull()
    expect(otherBookTitles({ title: 'Hong lou meng', originalTitle: null, editions: [] })).toBeNull()
    expect(
      otherBookTitles({
        title: 'Hong lou meng',
        originalTitle: null,
        editions: copies(10, 'Hong lou meng', null),
      }),
    ).toBeNull()
  })

  it('accepts a trailing equals sign and keeps a non-Latin original title first', () => {
    expect(
      otherBookTitles({
        title: 'Jiang cheng =',
        originalTitle: null,
        editions: copies(1, 'Jiang cheng', 'chi'),
      }),
    ).toEqual({ language: 'chi', native: [], english: [] })
    expect(
      otherBookTitles({
        title: 'Bai ye xing',
        originalTitle: '白夜行',
        editions: copies(1, 'Bai ye xing', 'chi'),
      }),
    ).toEqual({ language: 'chi', native: ['白夜行'], english: [] })
    expect(
      otherBookTitles({
        title: 'Jiang cheng =',
        originalTitle: null,
        editions: [edition('Jiang cheng', 'chi'), edition('', 'eng'), edition('   ', 'chi')],
      }),
    ).toEqual({ language: 'chi', native: [], english: [] })
  })
})
