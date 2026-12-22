import { ResourceUpstreamError } from '@server/kernel/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { metadataAddonsProvider, pickFanartLogo } from './metadata-addons'

afterEach(() => vi.unstubAllGlobals())

const omdb = (apiKey: string) => ({ baseUrl: 'https://www.omdbapi.com', apiKey })
const fanart = (apiKey: string) => ({ baseUrl: 'https://webservice.fanart.tv/v3', apiKey })
const AIRMETA = 'https://airmeta.app.test/v1'

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => handler(input.toString(), init))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('OMDb', () => {
  it('reports an exhausted personal key as an OMDb upstream error', async () => {
    stubFetch(() => new Response(null, { status: 429 }))
    await expect(metadataAddonsProvider.omdbRatings(omdb('personal-key'), 'tt15239678')).rejects.toBeInstanceOf(
      ResourceUpstreamError,
    )
  })

  it('reads the IMDb, Rotten Tomatoes and Metacritic scores', async () => {
    const fetch = stubFetch(() =>
      Response.json({
        Response: 'True',
        Title: 'Dune: Part Two',
        Ratings: [
          { Source: 'Internet Movie Database', Value: '8.5/10' },
          { Source: 'Rotten Tomatoes', Value: '92%' },
          { Source: 'Metacritic', Value: '79/100' },
          { Source: 'Somewhere else', Value: '1/5' },
          { Source: 'Metacritic', Value: 'N/A' },
        ],
      }),
    )
    await expect(metadataAddonsProvider.omdbRatings(omdb('key'), 'tt15239678')).resolves.toEqual({
      title: 'Dune: Part Two',
      ratings: [
        { source: 'imdb', value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' },
        { source: 'rottenTomatoes', value: '92%', url: null },
        { source: 'metacritic', value: '79/100', url: null },
      ],
    })
    expect(String(fetch.mock.calls[0][0])).toBe('https://www.omdbapi.com/?apikey=key&i=tt15239678')
  })

  it("says why OMDb refused, in OMDb's words", async () => {
    stubFetch(() => Response.json({ Response: 'False', Error: 'Invalid API key!' }, { status: 401 }))
    await expect(metadataAddonsProvider.omdbRatings(omdb('bad'), 'tt1')).rejects.toThrow(
      'OMDb request failed: 401 (Invalid API key!)',
    )
    stubFetch(() => Response.json({ Response: 'False', Error: 'Incorrect IMDb ID.' }))
    await expect(metadataAddonsProvider.omdbRatings(omdb('key'), 'tt0')).rejects.toThrow('OMDb: Incorrect IMDb ID.')
    stubFetch(() => Response.json({ Response: 'False' }))
    await expect(metadataAddonsProvider.omdbRatings(omdb('key'), 'tt0')).rejects.toThrow('OMDb: no answer')
    stubFetch(() => new Response('oops', { status: 500 }))
    await expect(metadataAddonsProvider.omdbRatings(omdb('key'), 'tt0')).rejects.toThrow('OMDb request failed: 500')
    stubFetch(() => {
      throw new TypeError('network down')
    })
    await expect(metadataAddonsProvider.omdbRatings(omdb('key'), 'tt0')).rejects.toThrow('OMDb request failed.')
  })
})

describe('through AirMeta', () => {
  it('reads OMDb, fanart.tv and MDBList at AirMeta without a key', async () => {
    const fetch = stubFetch((url) => {
      if (url.includes('/omdb/')) return Response.json({ Response: 'True', Title: 'Dune: Part Two', Ratings: [] })
      if (url.includes('/fanart/'))
        return Response.json({ hdmovielogo: [{ url: 'https://fanart/en.png', lang: 'en' }] })
      return Response.json({ title: 'Dune: Part Two', ratings: [] })
    })
    await metadataAddonsProvider.omdbRatings({ baseUrl: `${AIRMETA}/omdb`, apiKey: null }, 'tt15239678')
    await metadataAddonsProvider.fanartLogo(
      { baseUrl: `${AIRMETA}/fanart`, apiKey: null },
      { kind: 'movie', tmdbId: 693134 },
      null,
    )
    await metadataAddonsProvider.mdblistRatings({ baseUrl: `${AIRMETA}/mdblist`, apiKey: null }, 'movie', 'tt15239678')
    expect(fetch.mock.calls.map(([url]) => url.toString())).toEqual([
      `${AIRMETA}/omdb/?i=tt15239678`,
      `${AIRMETA}/fanart/movies/693134`,
      `${AIRMETA}/mdblist/imdb/movie/tt15239678`,
    ])
  })
})

describe('MDBList', () => {
  it('reads the scores it aggregates, in the form each site shows them', async () => {
    const fetch = stubFetch(() =>
      Response.json({
        title: 'Dune: Part Two',
        ratings: [
          { source: 'imdb', value: 8.5, score: 85 },
          { source: 'tomatoes', value: 92, score: 92 },
          { source: 'metacritic', value: 79, score: 79 },
          { source: 'letterboxd', value: 4.4, score: 88, url: 'https://letterboxd.com/film/dune-part-two/' },
          { source: 'trakt', value: 86, score: 86 },
          { source: 'tomatoesaudience', value: 95, score: 95 },
          { source: 'tmdb', value: null, score: null },
        ],
      }),
    )
    await expect(
      metadataAddonsProvider.mdblistRatings(
        { baseUrl: 'https://api.mdblist.com', apiKey: 'key' },
        'show',
        'tt15239678',
      ),
    ).resolves.toEqual({
      title: 'Dune: Part Two',
      ratings: [
        { source: 'imdb', value: '8.5/10', url: 'https://www.imdb.com/title/tt15239678/' },
        { source: 'rottenTomatoes', value: '92%', url: null },
        { source: 'metacritic', value: '79/100', url: null },
        { source: 'letterboxd', value: '4.4/5', url: 'https://letterboxd.com/film/dune-part-two/' },
        { source: 'trakt', value: '86%', url: null },
      ],
    })
    expect(String(fetch.mock.calls[0][0])).toBe('https://api.mdblist.com/imdb/show/tt15239678?apikey=key')
  })
})

describe('fanart.tv', () => {
  it('reads a film logo by TMDB id and a series logo by TVDB id', async () => {
    const fetch = stubFetch((url) =>
      url.includes('/movies/')
        ? Response.json({ hdmovielogo: [{ url: 'https://fanart/en.png', lang: 'en', likes: '3' }] })
        : Response.json({ clearlogo: [{ url: 'https://fanart/zh.png', lang: 'zh', likes: '1' }] }),
    )
    await expect(
      metadataAddonsProvider.fanartLogo(fanart('key'), { kind: 'movie', tmdbId: 693134 }, 'zh'),
    ).resolves.toBe('https://fanart/en.png')
    await expect(
      metadataAddonsProvider.fanartLogo(fanart('key'), { kind: 'tv', tvdbId: '424536' }, 'zh'),
    ).resolves.toBe('https://fanart/zh.png')
    expect(fetch.mock.calls.map(([url]) => url.toString())).toEqual([
      'https://webservice.fanart.tv/v3/movies/693134?api_key=key',
      'https://webservice.fanart.tv/v3/tv/424536?api_key=key',
    ])
  })

  it('answers no logo for a title fanart.tv does not know, and fails on other errors', async () => {
    stubFetch(() => Response.json({ status: 'error', 'error message': 'Not found' }, { status: 404 }))
    await expect(
      metadataAddonsProvider.fanartLogo(fanart('key'), { kind: 'movie', tmdbId: 1 }, null),
    ).resolves.toBeNull()
    stubFetch(() => new Response('{}', { status: 401 }))
    await expect(metadataAddonsProvider.fanartLogo(fanart('bad'), { kind: 'movie', tmdbId: 1 }, null)).rejects.toThrow(
      'fanart.tv request failed: 401',
    )
  })

  it('prefers the reader language, then English, then art without words, most liked first', () => {
    const images = [
      { url: 'fr', lang: 'fr', likes: '9' },
      { url: 'none', lang: '00', likes: '1' },
      { url: 'en-low', lang: 'en', likes: '1' },
      { url: 'en-high', lang: 'en', likes: '5' },
      { lang: 'zh' },
    ]
    expect(pickFanartLogo(images, 'zh')).toBe('en-high')
    expect(pickFanartLogo([...images, { url: 'zh', lang: 'zh' }], 'zh')).toBe('zh')
    expect(pickFanartLogo([{ url: 'none' }, { url: 'fr', lang: 'fr' }], null)).toBe('none')
    expect(pickFanartLogo([], 'zh')).toBeNull()
  })
})

const BANGUMI_DIRECT = { baseUrl: 'https://api.bgm.tv', viaAirMeta: false }
const BANGUMI_AIRMETA = { baseUrl: 'https://airmeta.test/api/mirrors/bangumi', viaAirMeta: true }

describe('Bangumi', () => {
  it('searches anime by name on Bangumi itself with its POST search, and reads a subject, naming the client', async () => {
    const fetch = stubFetch((url) =>
      url.includes('/search/')
        ? Response.json({
            data: [
              {
                id: 400602,
                name: '葬送のフリーレン',
                name_cn: '葬送的芙莉莲',
                rating: { score: 9 },
                images: { common: 'https://lain/c.jpg' },
              },
            ],
          })
        : Response.json({ id: 400602, name: '葬送のフリーレン', name_cn: '', rating: { score: 0 }, images: {} }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, '葬送のフリーレン')).resolves.toEqual({
      id: 400602,
      name: '葬送のフリーレン',
      nameCn: '葬送的芙莉莲',
      score: 9,
      imageUrl: 'https://lain/c.jpg',
    })
    await expect(metadataAddonsProvider.bangumiSubject(BANGUMI_DIRECT, 400602)).resolves.toEqual({
      id: 400602,
      name: '葬送のフリーレン',
      nameCn: null,
      score: null,
      imageUrl: null,
    })
    const [url, init] = fetch.mock.calls[0] as [string | URL, RequestInit]
    expect(String(url)).toBe('https://api.bgm.tv/v0/search/subjects?limit=10')
    expect(String(fetch.mock.calls[1][0])).toBe('https://api.bgm.tv/v0/subjects/400602')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ keyword: '葬送のフリーレン', filter: { type: [2] } })
    expect((init?.headers as Record<string, string>)['User-Agent']).toMatch(/^airtrove\//)
  })

  it('answers null when nothing matches, and fails for a subject without a name', async () => {
    stubFetch((url) => (url.includes('/search/') ? Response.json({ data: [] }) : Response.json({ id: 1 })))
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, 'nothing')).resolves.toBeNull()
    await expect(metadataAddonsProvider.bangumiSubject(BANGUMI_DIRECT, 1)).rejects.toThrow(
      'Bangumi returned no subject.',
    )
  })

  it('reads the aliases and release year of a search result, skipping unusable entries', async () => {
    stubFetch(() =>
      Response.json({
        data: [
          {
            id: 1,
            name: '葬送のフリーレン',
            name_cn: '葬送的芙莉莲',
            date: '2023-09-29',
            infobox: [
              {
                key: '别名',
                value: [{ v: 'Sousou no Frieren' }, { k: 'en', v: 'Frieren' }, { v: '  ' }, { v: 3 }, null],
              },
            ],
          },
        ],
      }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, '葬送のフリーレン')).resolves.toEqual({
      id: 1,
      name: '葬送のフリーレン',
      nameCn: '葬送的芙莉莲',
      score: null,
      imageUrl: null,
      aliases: ['Sousou no Frieren', 'Frieren'],
      releaseYear: 2023,
    })

    stubFetch(() =>
      Response.json({
        data: [
          {
            id: 2,
            name: '葬送のフリーレン',
            date: '2023-09-29',
            infobox: [{ key: '别名', value: 'Frieren' }],
          },
        ],
      }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, '葬送のフリーレン')).resolves.toEqual({
      id: 2,
      name: '葬送のフリーレン',
      nameCn: null,
      score: null,
      imageUrl: null,
      aliases: ['Frieren'],
      releaseYear: 2023,
    })
  })

  it('leaves out aliases and release year when the search result has no usable ones', async () => {
    const answers = [
      { infobox: null, date: null },
      { infobox: { key: '别名', value: ['Frieren'] }, date: '' },
      { infobox: [], date: 'unknown' },
    ]
    for (const answer of answers) {
      stubFetch(() => Response.json({ data: [{ id: 1, name: '葬送のフリーレン', ...answer }] }))
      await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, '葬送のフリーレン')).resolves.toEqual({
        id: 1,
        name: '葬送のフリーレン',
        nameCn: null,
        score: null,
        imageUrl: null,
      })
    }
  })

  it('takes the right subject when a namesake of another year comes first', async () => {
    const fetch = stubFetch(() =>
      Response.json({
        data: [
          {
            id: 1704,
            name: 'HUNTER×HUNTER',
            name_cn: '全职猎人',
            date: '1999-10-16',
            rating: { score: 9 },
          },
          {
            id: 21032,
            name: 'HUNTER×HUNTER',
            name_cn: '全职猎人（2011）',
            date: '2011-10-02',
            rating: { score: 8.8 },
          },
        ],
      }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, 'HUNTER×HUNTER', '2011')).resolves.toMatchObject({
      id: 21032,
      nameCn: '全职猎人（2011）',
      score: 8.8,
      releaseYear: 2011,
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('answers no match when no subject has the title and year', async () => {
    const fetch = stubFetch(() =>
      Response.json({
        data: [
          { id: 1704, name: 'HUNTER×HUNTER', name_cn: '全职猎人', date: '1999-10-16', rating: { score: 9 } },
          { id: 21033, name: 'Another title', name_cn: '别的', date: '2011-10-02', rating: { score: 8 } },
        ],
      }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, 'HUNTER×HUNTER', '2011')).resolves.toBeNull()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps the first matching subject when several match', async () => {
    const fetch = stubFetch(() =>
      Response.json({
        data: [
          { id: 2789, name: 'らんま1/2', name_cn: '乱马1/2', date: '1989-04-15', rating: { score: 8 } },
          { id: 489820, name: 'らんま1/2', name_cn: '乱马1/2（2024）', date: '2024-10-06', rating: { score: 7.8 } },
          { id: 489821, name: 'らんま1/2', name_cn: '乱马1/2 第二季', date: '2024-10-06', rating: { score: 7.6 } },
        ],
      }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, 'らんま1/2', '2024')).resolves.toMatchObject({
      id: 489820,
      nameCn: '乱马1/2（2024）',
      score: 7.8,
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('fails on a search answer without a usable result list or subject', async () => {
    for (const body of [{}, { data: null }, { data: [{ id: 1 }] }]) {
      stubFetch(() => Response.json(body))
      await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_DIRECT, 'nothing')).rejects.toBeInstanceOf(
        ResourceUpstreamError,
      )
    }
  })

  it('searches through AirMeta with a GET and reads the subject there', async () => {
    const fetch = stubFetch((url) =>
      url.includes('/search/')
        ? Response.json({ data: [{ id: 400602, name: '葬送のフリーレン', name_cn: '葬送的芙莉莲' }] })
        : Response.json({ id: 400602, name: '葬送のフリーレン' }),
    )
    await expect(metadataAddonsProvider.bangumiSearch(BANGUMI_AIRMETA, '葬送のフリーレン')).resolves.toMatchObject({
      id: 400602,
      nameCn: '葬送的芙莉莲',
    })
    await expect(metadataAddonsProvider.bangumiSubject(BANGUMI_AIRMETA, 400602)).resolves.toMatchObject({ id: 400602 })
    const [url, init] = fetch.mock.calls[0]
    const search = new URL(String(url))
    expect(`${search.origin}${search.pathname}`).toBe('https://airmeta.test/api/mirrors/bangumi/v0/search/subjects')
    expect(Object.fromEntries(search.searchParams)).toEqual({ limit: '10', keyword: '葬送のフリーレン', type: '2' })
    expect(init?.method ?? 'GET').toBe('GET')
    expect(init?.body).toBeUndefined()
    expect(String(fetch.mock.calls[1][0])).toBe('https://airmeta.test/api/mirrors/bangumi/v0/subjects/400602')
  })
})
