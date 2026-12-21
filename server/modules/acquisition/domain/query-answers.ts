import { releaseSourceLabel } from '@shared/indexer-search'
import { normalizeTitle } from '@shared/media-names'
import type { IndexerSearchItem } from '@shared/types/acquisition'

const FILLER = new Set([
  'the',
  'a',
  'an',
  'of',
  'and',
  'in',
  'on',
  'to',
  'for',
  'de',
  'la',
  'le',
  'el',
  'der',
  'die',
  'audiobook',
])
const WRITTEN_IN_CHARACTERS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

// [spec: indexing/search/ignored-query-dropped]
// [spec: indexing/anynab/searched-by-every-name]
export function answersToQuery(query: string, items: IndexerSearchItem[], names: readonly string[] = []) {
  const terms = [...new Set([query, ...names].flatMap(queryTerms))]
  if (!terms.length) return { kept: items, ignored: [] }
  const tally = new Map<string, { naming: number; all: number }>()
  for (const item of items) {
    const count = tally.get(releaseSourceLabel(item)) ?? { naming: 0, all: 0 }
    count.all += 1
    if (namesAny(item.title, terms)) count.naming += 1
    tally.set(releaseSourceLabel(item), count)
  }
  const named = new Set([...tally].filter(([, count]) => count.naming * 2 >= count.all).map(([source]) => source))
  const ignored = new Map([...tally].filter(([source]) => !named.has(source)).map(([source, { all }]) => [source, all]))
  return {
    kept: ignored.size ? items.filter((item) => named.has(releaseSourceLabel(item))) : items,
    ignored: [...ignored].map(([source, count]) => ({ source, count })),
  }
}

function queryTerms(query: string): string[] {
  const words = normalizeTitle(query)
    .split(' ')
    .filter((word) => word && !FILLER.has(word))
  const named = words.filter((word, index) => index === 0 || !/^\d+$/.test(word))
  return (named.length ? named : words).flatMap((word) => {
    if (!WRITTEN_IN_CHARACTERS.test(word)) return word.length > 1 || named.length === 0 ? [word] : []
    const characters = [...word]
    if (characters.length < 2) return [word]
    return characters.slice(1).map((character, index) => `${characters[index]}${character}`)
  })
}

function namesAny(title: string, terms: string[]): boolean {
  const normalized = normalizeTitle(title)
  const words = new Set(normalized.split(' '))
  return terms.some((term) => (WRITTEN_IN_CHARACTERS.test(term) ? normalized.includes(term) : words.has(term)))
}
