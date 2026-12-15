import { describe, expect, it, vi } from 'vitest'
import { createAirMetaRecordingLyrics } from './airmeta-lyrics'

const root = 'https://airmeta.test'
const id = 'bb417a2d-761d-4be5-b8b2-6445f1237844'
const found = {
  recording: id,
  source: 'netease',
  sourceId: '287057',
  synced: true,
  text: '[00:01.00]逆光',
  checkedAt: 'x',
}

function fixture(response: () => Response) {
  const fetch = vi.fn(async (_url: URL | RequestInfo) => response())
  return { provider: createAirMetaRecordingLyrics(root, fetch), fetch }
}

describe('AirMeta recording lyrics', () => {
  it('reads the lyrics of a recording', async () => {
    const { provider, fetch } = fixture(() => Response.json({ ...found, translation: '[00:01.00]Backlight' }))
    await expect(provider.lyrics(id.toUpperCase())).resolves.toEqual({
      source: 'netease',
      synced: true,
      text: '[00:01.00]逆光',
      translation: '[00:01.00]Backlight',
    })
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${root}/api/music/recordings/${id.toUpperCase()}/lyrics`)
  })

  it('leaves out an absent translation and answers a miss as none', async () => {
    await expect(fixture(() => Response.json(found)).provider.lyrics(id)).resolves.toEqual({
      source: 'netease',
      synced: true,
      text: '[00:01.00]逆光',
    })
    await expect(fixture(() => new Response(null, { status: 404 })).provider.lyrics(id)).resolves.toBeNull()
  })

  it.each([
    ['a failed read', () => new Response(null, { status: 500 })],
    ['a malformed answer', () => Response.json({ ...found, source: 'spotify' })],
    ['an answer for another recording', () => Response.json({ ...found, recording: 'other' })],
    ['a body that is not JSON', () => new Response('nope')],
  ])('rejects %s', async (_case, response) => {
    await expect(fixture(response).provider.lyrics(id)).rejects.toMatchObject({ status: 502 })
  })

  it('rejects a network failure and reports AirMeta busy', async () => {
    const offline = createAirMetaRecordingLyrics(root, async () => {
      throw new TypeError('offline')
    })
    await expect(offline.lyrics(id)).rejects.toMatchObject({ status: 502 })
    const busy = fixture(() => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
    await expect(busy.provider.lyrics(id)).rejects.toMatchObject({ retryAfterSeconds: 30 })
  })
})
