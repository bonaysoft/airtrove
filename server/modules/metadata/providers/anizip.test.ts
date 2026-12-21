import { MetadataBusyError } from '@server/kernel/errors'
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
})
