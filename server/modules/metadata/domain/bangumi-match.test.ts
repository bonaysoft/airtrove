import { describe, expect, it } from 'vitest'
import { matchesBangumiSubject } from './bangumi-match'

const subject = (overrides: Partial<Parameters<typeof matchesBangumiSubject>[0]> = {}) => ({
  name: '葬送のフリーレン',
  nameCn: '葬送的芙莉莲',
  ...overrides,
})

describe('Bangumi title match', () => {
  it.each([
    {
      name: 'another work with different years',
      searched: { originalTitle: '映画『タコピーの原罪 -ありがとう、また明日-』', releaseYear: 2026 },
      subject: subject({
        name: 'ドラえもん のび太の恐竜2006',
        nameCn: '哆啦A梦：大雄的恐龙2006',
        releaseYear: 2006,
      }),
      expected: false,
    },
    {
      name: 'another work without years',
      searched: { originalTitle: '映画『タコピーの原罪 -ありがとう、また明日-』' },
      subject: subject({
        name: 'ドラえもん のび太の恐竜2006',
        nameCn: '哆啦A梦：大雄的恐龙2006',
      }),
      expected: false,
    },
    {
      name: 'the same title and year',
      searched: { originalTitle: '機動戦士ガンダムSEED FREEDOM ZERO', releaseYear: 2027 },
      subject: subject({ name: '機動戦士ガンダムSEED FREEDOM ZERO', nameCn: null, releaseYear: 2027 }),
      expected: true,
    },
    {
      name: 'a shorter title contained in the searched one',
      searched: { originalTitle: '機動戦士ガンダムSEED FREEDOM ZERO', releaseYear: 2027 },
      subject: subject({ name: '機動戦士ガンダムSEED FREEDOM', nameCn: null, releaseYear: 2024 }),
      expected: false,
    },
    {
      name: 'a shorter title contained in the searched one without years',
      searched: { originalTitle: '機動戦士ガンダムSEED FREEDOM ZERO' },
      subject: subject({ name: '機動戦士ガンダムSEED FREEDOM', nameCn: null }),
      expected: false,
    },
    {
      name: 'a longer title containing the searched one',
      searched: { originalTitle: '機動戦士ガンダムSEED FREEDOM', releaseYear: 2024 },
      subject: subject({ name: '機動戦士ガンダムSEED FREEDOM ZERO', nameCn: null, releaseYear: 2027 }),
      expected: false,
    },
    {
      name: 'a longer title containing the searched one without years',
      searched: { originalTitle: '機動戦士ガンダムSEED FREEDOM' },
      subject: subject({ name: '機動戦士ガンダムSEED FREEDOM ZERO', nameCn: null }),
      expected: false,
    },
    {
      name: 'the same title with different punctuation and spacing',
      searched: { originalTitle: '劇場版「鬼滅の刃」無限城編 第一章 猗窩座再来' },
      subject: subject({ name: '劇場版 鬼滅の刃 無限城編 第一章 猗窩座再来', nameCn: null }),
      expected: true,
    },
    {
      name: 'the same title in full-width and half-width letters',
      searched: { originalTitle: 'ＨＵＮＴＥＲ×ＨＵＮＴＥＲ' },
      subject: subject({ name: 'HUNTER×HUNTER', nameCn: null }),
      expected: true,
    },
    {
      name: 'an alias',
      searched: { originalTitle: 'Sousou no Frieren' },
      subject: subject({ name: '葬送のフリーレン', nameCn: null, aliases: ['Sousou no Frieren'] }),
      expected: true,
    },
    {
      name: 'a Chinese name',
      searched: { originalTitle: '葬送的芙莉莲' },
      subject: subject({ name: '葬送のフリーレン', nameCn: '葬送的芙莉莲' }),
      expected: true,
    },
    {
      name: 'the same title another year apart',
      searched: { originalTitle: 'HUNTER×HUNTER', releaseYear: 2011 },
      subject: subject({ name: 'HUNTER×HUNTER', nameCn: null, releaseYear: 1999 }),
      expected: false,
    },
    {
      name: 'the same title one year apart',
      searched: { originalTitle: 'HUNTER×HUNTER', releaseYear: 2011 },
      subject: subject({ name: 'HUNTER×HUNTER', nameCn: null, releaseYear: 2010 }),
      expected: true,
    },
    {
      name: 'the same title two years apart',
      searched: { originalTitle: 'HUNTER×HUNTER', releaseYear: 2011 },
      subject: subject({ name: 'HUNTER×HUNTER', nameCn: null, releaseYear: 2009 }),
      expected: false,
    },
    {
      name: 'the same title without a subject year',
      searched: { originalTitle: 'HUNTER×HUNTER', releaseYear: 2011 },
      subject: subject({ name: 'HUNTER×HUNTER', nameCn: null }),
      expected: true,
    },
    {
      name: 'the same title without a searched year',
      searched: { originalTitle: 'HUNTER×HUNTER' },
      subject: subject({ name: 'HUNTER×HUNTER', nameCn: null, releaseYear: 1999 }),
      expected: true,
    },
    {
      name: 'an empty searched title',
      searched: { originalTitle: '' },
      subject: subject({ name: '', nameCn: null }),
      expected: false,
    },
    {
      name: 'a searched title of only symbols',
      searched: { originalTitle: '!!!' },
      subject: subject({ name: '!!!', nameCn: null }),
      expected: false,
    },
  ])('$name → $expected', ({ searched, subject: candidate, expected }) => {
    expect(matchesBangumiSubject(candidate, searched)).toBe(expected)
  })
})
