import { MetadataBusyError, ResourceUpstreamError } from '@server/kernel/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { aniZipEpisodes, createAniZipEpisodes } from './anizip'

afterEach(() => vi.unstubAllGlobals())

const BASE = 'https://airmeta.app.test/api/mirrors/anizip'

describe('ani.zip episodes', () => {
  it('gives the air date of an absolute episode and how many aired before it that day', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        episodes: {
          '1099': { absoluteEpisodeNumber: 1099, airDate: '2024-03-31' },
          '1100': { absoluteEpisodeNumber: 1100, airDate: '2024-04-07' },
          '1101': { absoluteEpisodeNumber: 1101, airDate: '2024-04-07' },
          S1: { airDate: '2024-04-07' },
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(aniZipEpisodes.airing(BASE, 37854, 1101)).resolves.toEqual({ date: '2024-04-07', sameDayBefore: 1 })
    await expect(aniZipEpisodes.airing(BASE, 37854, 1099)).resolves.toEqual({ date: '2024-03-31', sameDayBefore: 0 })
    await expect(aniZipEpisodes.airing(BASE, 37854, 2000)).resolves.toBeNull()
    expect((fetch.mock.calls as unknown as [string][])[0][0]).toBe(`${BASE}/mappings?themoviedb_id=37854`)
  })

  it('knows nothing when ani.zip does not know the series or cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ code: 404 }, { status: 404 })),
    )
    await expect(aniZipEpisodes.airing(BASE, 1, 1)).resolves.toBeNull()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('offline')
      }),
    )
    await expect(aniZipEpisodes.airing(BASE, 1, 1)).resolves.toBeNull()
  })

  it('turns a 429 from AirMeta into a busy error, and still knows nothing on a 404', async () => {
    const busy = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } }),
    })
    const airing = busy.airing(BASE, 1, 1)
    await expect(airing).rejects.toBeInstanceOf(MetadataBusyError)
    await expect(airing).rejects.toMatchObject({ retryAfterSeconds: 45 })

    const notFound = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => Response.json({ code: 404 }, { status: 404 }),
    })
    await expect(notFound.airing(BASE, 1, 1)).resolves.toBeNull()
  })
  it('answers every numbered, dated episode of a series with its date and same-day count', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        episodes: {
          '1099': { absoluteEpisodeNumber: 1099, airDate: '2024-03-31' },
          '1100': { absoluteEpisodeNumber: 1100, airDate: '2024-04-07' },
          '1101': { absoluteEpisodeNumber: 1101, airDate: '2024-04-07' },
          S1: { airDate: '2024-04-07' },
          bad: { absoluteEpisodeNumber: 1102, airDate: 'not-a-date' },
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const episodes = await aniZipEpisodes.airings(BASE, 37854)
    expect(episodes?.size).toBe(3)
    expect(episodes?.get(1099)).toEqual({ date: '2024-03-31', sameDayBefore: 0 })
    expect(episodes?.get(1100)).toEqual({ date: '2024-04-07', sameDayBefore: 0 })
    expect(episodes?.get(1101)).toEqual({ date: '2024-04-07', sameDayBefore: 1 })
    expect((fetch.mock.calls as unknown as [string][])[0]?.[0]).toBe(`${BASE}/mappings?themoviedb_id=37854`)
  })

  it('answers null on a 404, busy on a 429, and a failure when ani.zip errors or cannot be read', async () => {
    const notFound = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => Response.json({ code: 404 }, { status: 404 }),
    })
    await expect(notFound.airings(BASE, 1)).resolves.toBeNull()

    const busy = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } }),
    })
    await expect(busy.airings(BASE, 1)).rejects.toBeInstanceOf(MetadataBusyError)
    await expect(busy.airings(BASE, 1)).rejects.toMatchObject({ retryAfterSeconds: 45 })

    const failed = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => new Response(null, { status: 500 }),
    })
    await expect(failed.airings(BASE, 1)).rejects.toBeInstanceOf(ResourceUpstreamError)

    const offline = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => {
        throw new TypeError('offline')
      },
    })
    await expect(offline.airings(BASE, 1)).rejects.toBeInstanceOf(ResourceUpstreamError)

    const unreadable = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => new Response('not json', { status: 200 }),
    })
    await expect(unreadable.airings(BASE, 1)).rejects.toBeInstanceOf(ResourceUpstreamError)
  })

  it('answers a series with its titles and airings from one request', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        titles: {
          'x-jat': 'Sousou no Frieren',
          ja: '葬送のフリーレン',
          en: 'Frieren: Beyond Journey`s End',
          fr: 'Frieren',
          'zh-Hans': '葬送的芙莉莲',
        },
        episodes: {
          '7': { absoluteEpisodeNumber: 7, airDate: '2023-10-20' },
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const series = await aniZipEpisodes.series(BASE, 209867)
    expect(series?.titles).toEqual([
      'Sousou no Frieren',
      '葬送のフリーレン',
      'Frieren: Beyond Journey`s End',
      'Frieren',
      '葬送的芙莉莲',
    ])
    expect(series?.airings.get(7)).toEqual({ date: '2023-10-20', sameDayBefore: 0 })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((fetch.mock.calls as unknown as [string][])[0]?.[0]).toBe(`${BASE}/mappings?themoviedb_id=209867`)
  })

  it('keeps only the good title strings and still answers the airings, and answers null on a 404', async () => {
    const airings = { '7': { absoluteEpisodeNumber: 7, airDate: '2023-10-20' } }
    const cases: Array<[unknown, string[]]> = [
      [undefined, []],
      [null, []],
      [['Sousou no Frieren'], []],
      [
        { good: 'Sousou no Frieren', number: 1, missing: null, blank: '   ', also: 'Frieren' },
        ['Sousou no Frieren', 'Frieren'],
      ],
    ]
    for (const [titles, expected] of cases) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ ...(titles === undefined ? {} : { titles }), episodes: airings })),
      )
      const series = await aniZipEpisodes.series(BASE, 209867)
      expect(series?.titles).toEqual(expected)
      expect(series?.airings.get(7)).toEqual({ date: '2023-10-20', sameDayBefore: 0 })
    }

    const notFound = createAniZipEpisodes({
      origin: 'https://airmeta.app.test',
      fetch: async () => Response.json({ code: 404 }, { status: 404 }),
    })
    await expect(notFound.series(BASE, 1)).resolves.toBeNull()
  })
})
