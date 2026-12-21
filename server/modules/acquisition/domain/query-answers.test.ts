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

  it('drops a source most of whose releases name no word of the query, even one that happens to', () => {
    const feed = [
      item('まおきん～女子校教師の俺の金玉に魔王が宿った件～ 第01-02巻', 'Feed'),
      item('Dragon Ball Super Beerus S01E11 1080p', 'Feed'),
      item('[Shridhuu][4K] Renegade Immortal - 仙逆 - EP172', 'Feed'),
      item('Dead Like You - Peter James', 'Feed'),
    ]
    const answer = answersToQuery('乡村教师 刘慈欣', [...feed, item('乡村教师 (刘慈欣)', 'Books')])
    expect(answer.kept.map(({ title }) => title)).toEqual(['乡村教师 (刘慈欣)'])
    expect(answer.ignored).toEqual([{ source: 'Feed', count: 4 }])
  })

  it('keeps a source most of whose releases name the query, weak titles included', () => {
    const books = [item('活着 余华 epub', 'Books'), item('余华 作品集', 'Books'), item('Collected Works', 'Books')]
    expect(kept('活着 余华', books)).toEqual(['活着 余华 epub', '余华 作品集', 'Collected Works'])
  })

  it('keeps everything when the query has no word to look for', () => {
    expect(kept('', [item('Anything')])).toEqual(['Anything'])
  })
})

describe('answersToQuery by every name [spec: indexing/anynab/searched-by-every-name]', () => {
  it('keeps a source whose releases are named by another name of the work', () => {
    const shares = [item('流浪地球 4K', 'NabMux'), item('流浪地球 1080p', 'NabMux')]
    expect(answersToQuery('The Wandering Earth 2019', shares).kept).toEqual([])
    expect(answersToQuery('The Wandering Earth 2019', shares, ['The Wandering Earth', '流浪地球']).kept).toEqual(shares)
  })
})
