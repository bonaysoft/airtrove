import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import type { MetadataRead } from '../ports'
import { createAirMetaMusicIds } from './airmeta-music-ids'
import { createMetadataCloud } from './metadata-cloud'

describe("AirMeta's music ids", () => {
  it('reads /api/lookup/id-mappings for each item in one batch, with the hints it has, and answers its AirMeta ids', async () => {
    const batch = vi.fn(async (reads: MetadataRead[]) =>
      [
        {
          status: 200,
          body: {
            source: 'deezer',
            type: 'track',
            id: '3135556',
            musicbrainz: { recording: 'r-mbid', releaseGroup: 'g-mbid', artist: 'a-mbid' },
            airmeta: { song: 'mb-r-mbid', album: 'mb-g-mbid', artist: 'mb-a-mbid' },
            via: 'isrc',
            title: 'Harder, Better, Faster, Stronger',
            artist: 'Daft Punk',
            checkedAt: '2026-12-04T00:00:00Z',
          },
        },
        { status: 200, body: { musicbrainz: null, airmeta: null, title: 'Unknown', artist: null } },
        { status: 404, body: { type: 'not-found' } },
        { status: 502, body: null },
      ].slice(0, reads.length),
    )
    const ids = createAirMetaMusicIds({ batch })

    const matches = await ids.match([
      { source: 'deezer', type: 'track', id: '3135556' },
      { source: 'spotify', type: 'album', id: '4LH4d3cOWNNsVw41Gqt2kv', title: 'Kid A', artist: 'Radiohead' },
      { source: 'applemusic', type: 'artist', id: '1' },
      { source: 'deezer', type: 'album', id: '2' },
    ])

    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0][0]).toEqual([
      { provider: 'ids', path: 'deezer/track/3135556' },
      { provider: 'ids', path: 'spotify/album/4LH4d3cOWNNsVw41Gqt2kv?title=Kid+A&artist=Radiohead' },
      { provider: 'ids', path: 'applemusic/artist/1' },
      { provider: 'ids', path: 'deezer/album/2' },
    ])
    expect(matches).toEqual([
      {
        airmeta: { song: 'mb-r-mbid', album: 'mb-g-mbid', artist: 'mb-a-mbid' },
        title: 'Harder, Better, Faster, Stronger',
        artist: 'Daft Punk',
      },
      { airmeta: null, title: 'Unknown', artist: null },
      null,
      undefined,
    ])
  })

  it('reads nothing for no items, and fails when AirMeta cannot be reached', async () => {
    const batch = vi.fn(async () => {
      throw new Error('AirMeta batch failed: 503')
    })
    const ids = createAirMetaMusicIds({ batch })
    await expect(ids.match([])).resolves.toEqual([])
    expect(batch).not.toHaveBeenCalled()
    await expect(ids.match([{ source: 'deezer', type: 'track', id: '1' }])).rejects.toThrow('503')
  })
})

describe('pending song identity', () => {
  const query = { source: 'netease', type: 'track', id: '501' } as const
  const origin = 'https://metadata.example'
  const keyPath = '/api/lookup/id-mappings/netease/track/501'

  it.each([202, 429, 503])('honors Retry-After on single and batched reads with status %i', async (status) => {
    const body = status === 202 ? { state: 'pending' } : { status }
    const delay = 1200
    const onBusy = vi.fn()
    const send = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input)
      return url.pathname === keyPath
        ? Response.json(body, { status, headers: { 'Retry-After': String(delay) } })
        : Response.json({ responses: [{ status, body, retryAfter: delay }] }, { status: 201 })
    })
    const ids = createAirMetaMusicIds(createMetadataCloud(origin, send, Date.now, { onBusy }), { origin, fetch: send })
    const errorType = status === 202 ? MetadataPendingError : MetadataBusyError
    await expect(ids.get(query)).rejects.toBeInstanceOf(errorType)
    await expect(ids.get(query)).rejects.toMatchObject({ retryAfterSeconds: delay })
    expect(new URL(send.mock.calls[0]?.[0] as URL).pathname).toBe(keyPath)
    await expect(ids.match([query])).rejects.toEqual(new errorType(delay))
    if (status === 202) expect(onBusy).not.toHaveBeenCalled()
    else expect(onBusy).toHaveBeenCalledExactlyOnceWith(delay)
  })

  it('reads known identities and distinguishes missing tracks from an unavailable endpoint', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ airmeta: { song: 'am-song', album: 'am-album' } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json(null))
    const ids = createAirMetaMusicIds({ batch: vi.fn() }, { origin, fetch: send })
    await expect(ids.get(query)).resolves.toMatchObject({ airmeta: { song: 'am-song', album: 'am-album' } })
    await expect(ids.get(query)).resolves.toBeNull()
    await expect(ids.get(query)).rejects.toEqual(new MetadataPendingError(60))
    await expect(ids.get(query)).resolves.toBeNull()
  })
})
