import { describe, expect, it, vi } from 'vitest'
import { getMusicSourceItem } from './music-source-items'

describe('a music service item by its id there', () => {
  it('gives what AirMeta knows, with its page on the service', async () => {
    const match = vi.fn(async () => [{ airmeta: null, title: 'Demo', artist: 'Radiohead' }])
    await expect(
      getMusicSourceItem({ musicIds: { match } }, 'spotify', 'track', '6LgJvl0Xdtc73RJ1mmpotq'),
    ).resolves.toEqual({
      source: 'spotify',
      type: 'track',
      id: '6LgJvl0Xdtc73RJ1mmpotq',
      airmeta: null,
      title: 'Demo',
      artist: 'Radiohead',
      sourceUrl: 'https://open.spotify.com/track/6LgJvl0Xdtc73RJ1mmpotq',
    })
  })

  it('cannot be checked without AirMeta, or when AirMeta cannot be reached or answer', async () => {
    const unavailable = { status: 502, code: 'AIRMETA_UNAVAILABLE' }
    await expect(getMusicSourceItem({}, 'deezer', 'track', '1')).rejects.toMatchObject(unavailable)
    const down = vi.fn(async () => {
      throw new Error('AirMeta batch failed: 503')
    })
    await expect(getMusicSourceItem({ musicIds: { match: down } }, 'deezer', 'track', '1')).rejects.toMatchObject(
      unavailable,
    )
    const silent = vi.fn(async () => [undefined])
    await expect(getMusicSourceItem({ musicIds: { match: silent } }, 'deezer', 'track', '1')).rejects.toMatchObject(
      unavailable,
    )
    const missing = vi.fn(async () => [null])
    await expect(getMusicSourceItem({ musicIds: { match: missing } }, 'deezer', 'track', '1')).rejects.toMatchObject({
      status: 404,
    })
  })
})
