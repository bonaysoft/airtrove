import type { IndexerSearchItem } from '@shared/types/acquisition'
import { describe, expect, it } from 'vitest'
import { answersToQuery } from './query-answers'

const item = (title: string, indexer = 'Source') => ({ id: title, title, indexer }) as IndexerSearchItem
const kept = (query: string, items: IndexerSearchItem[]) => answersToQuery(query, items).kept.map(({ title }) => title)

describe('answersToQuery [spec: indexing/search/ignored-query-dropped]', () => {
  it('keeps a source that names part of a Chinese query in either script', () => {
    expect(kept('仙剑奇侠传三 原声', [item('仙劍奇俠傳3 OST')])).toEqual(['仙劍奇俠傳3 OST'])
  })

  it('drops a source whose releases name no word of the query, and reports it', () => {
    const answer = answersToQuery('The Name of the Wind audiobook', [
      item('The Witcher S01E01', 'Feed'),
      item('Audiobook of the Week', 'Feed'),
      item('Patrick Rothfuss - The Name of the Wind', 'Books'),
    ])
    expect(answer.kept.map(({ title }) => title)).toEqual(['Patrick Rothfuss - The Name of the Wind'])
    expect(answer.ignored).toEqual([{ source: 'Feed', count: 2 }])
  })

  it('does not take a number alone as naming the query', () => {
    expect(kept('Dune 2021', [item('Other 2021 1080p')])).toEqual([])
    expect(kept('1984', [item('1984 George Orwell')])).toEqual(['1984 George Orwell'])
  })

  it('takes a number that opens the query as part of the title', () => {
    expect(kept('1984 乔治·奥威尔', [item('1984 - George Orwell')])).toEqual(['1984 - George Orwell'])
    expect(kept('2046 王家卫', [item('Other 1984 1080p')])).toEqual([])
  })

  it('keeps everything when the query has no word to look for', () => {
    expect(kept('', [item('Anything')])).toEqual(['Anything'])
  })
})
