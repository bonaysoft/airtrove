import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAirMetaMusicGenres, resetMusicGenreGraphs } from './airmeta-music-genres'

const origin = 'https://airmeta.test'
function answer(parent: string) {
  return Response.json(
    { genres: [{ name: 'New Style', parents: [parent], fusionOf: ['Electronic'], ancestors: ['pop'] }] },
    { headers: { ETag: '"abc"' } },
  )
}

afterEach(() => {
  resetMusicGenreGraphs()
  vi.restoreAllMocks()
})

describe('music relationships [spec: music/library/genre-refresh]', () => {
  it('reads once per request, shares the graph and revalidates a changed source', async () => {
    let now = 0
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(answer('C-Pop'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(answer('Rock'))
    const request = () => createAirMetaMusicGenres({ origin, fetch }, () => now)
    const read = request()
    const [first, second] = await Promise.all([read(), read()])
    expect(first).toBe(second)
    expect(first.get('new style')).toEqual(['c-pop', 'electronic'])
    expect(await request()()).toBe(first)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0][0])).toBe('https://airmeta.test/api/music/genres')
    now += 24 * 60 * 60_000
    expect(await request()()).toBe(first)
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('If-None-Match')).toBe('"abc"')
    now += 24 * 60 * 60_000
    expect((await request()()).get('new style')).toEqual(['rock', 'electronic'])
  })
  it('logs failed refreshes and retains the last good graph through the retry window', async () => {
    let now = 0
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(answer('C-Pop'))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ genres: [] }))
      .mockResolvedValueOnce(answer('Rock'))
    const read = () => createAirMetaMusicGenres({ origin, fetch }, () => now)()
    const first = await read()
    now += 24 * 60 * 60_000
    expect(await read()).toBe(first)
    expect(await read()).toBe(first)
    expect(fetch).toHaveBeenCalledTimes(2)
    now += 60_000
    expect(await read()).toBe(first)
    expect(warning).toHaveBeenCalledTimes(2)
    now += 60_000
    expect((await read()).get('new style')).toContain('rock')
  })
  it('keeps unrelated instances isolated and retries a cold start after an outage', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let now = 0
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(answer('Rock'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(answer('Pop'))
    await createAirMetaMusicGenres({ origin, fetch }, () => now)()
    const read = () => createAirMetaMusicGenres({ origin: 'https://another.test', fetch }, () => now)()
    expect((await read()).size).toBe(0)
    now += 60_000
    expect((await read()).get('new style')).toContain('pop')
  })
})
