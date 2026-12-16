import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import type { MetadataRead, MetadataReadResult } from '../ports'
import { createAirMetaMusicIds, createAirMetaPlatformTrackIds } from './airmeta-music-ids'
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

describe("AirMeta's catalog ids of a song [spec: music/get/song-from-source]", () => {
  const REC = 'bb417a2d-761d-4be5-b8b2-6445f1237844'
  const SONG = `mb-${REC}`

  it('reads the reverse id mapping of the AirMeta song, and keeps each catalog song id it confirmed, in order', async () => {
    const batch = vi.fn(async (_reads: MetadataRead[]) => [
      {
        status: 200,
        body: {
          airmeta: { type: 'song', id: SONG },
          sources: {
            netease: {
              state: 'checked',
              checkedAt: '2026-12-15T04:12:31.029Z',
              ids: [
                { type: 'track', id: '287057', release: 'r', disc: 1, position: 2, via: 'album' },
                { type: 'album', id: '28520' },
                { type: 'track', id: '' },
                null,
                { type: 'track', id: '1820001' },
              ],
            },
            qqmusic: { state: 'unavailable', checkedAt: null, ids: [] },
            kugou: { state: 'pending' },
            kuwo: { state: 'checked', ids: 'none' },
          },
        },
      },
    ])
    const tracks = await createAirMetaPlatformTrackIds({ batch }).forSong(SONG)
    expect(batch.mock.calls[0]?.[0]).toEqual([{ provider: 'ids', path: `airmeta/song/${SONG}` }])
    expect(tracks).toEqual({
      netease: {
        state: 'checked',
        trackIds: ['287057', '1820001'],
        editions: { '287057': { releaseGroupMbid: null, releaseMbid: 'r' } },
      },
      qqmusic: { state: 'unavailable', trackIds: [] },
      kuwo: { state: 'checked', trackIds: [] },
      kugou: { state: 'pending', trackIds: [], retryAfterSeconds: undefined },
    })
  })

  it('answers nothing when AirMeta answers with no mapping', async () => {
    for (const result of [
      { status: 200, body: null },
      { status: 200, body: { sources: 1 } },
    ]) {
      const ids = createAirMetaPlatformTrackIds({ batch: vi.fn(async () => [result]) })
      expect(await ids.forSong(SONG)).toBeUndefined()
    }
    expect(await createAirMetaPlatformTrackIds({ batch: vi.fn(async () => []) }).forSong(SONG)).toBeUndefined()
  })

  it('is busy when AirMeta does not answer the reverse lookup', async () => {
    const unanswered: MetadataReadResult[] = [
      { status: 503, body: null },
      { status: 503, body: { type: 'https://airmeta.tftt.cc/problems/upstream-busy' } },
      { status: 429, body: null, retryAfterSeconds: 45 },
      { status: 502, body: null, unanswered: true },
    ]
    for (const result of unanswered) {
      const ids = createAirMetaPlatformTrackIds({ batch: vi.fn(async () => [result]) })
      await expect(ids.forSong(SONG)).rejects.toBeInstanceOf(MetadataBusyError)
    }
    const limited = createAirMetaPlatformTrackIds({
      batch: vi.fn(async () => [{ status: 429, body: null, retryAfterSeconds: 45 }]),
    })
    await expect(limited.forSong(SONG)).rejects.toMatchObject({ retryAfterSeconds: 45 })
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

  it('carries a batch Retry-After onto pending or unsearched reverse catalogs', async () => {
    const onBusy = vi.fn()
    const send = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          responses: [
            {
              status: 200,
              headers: { 'retry-after': '47' },
              body: {
                sources: {
                  netease: { state: 'checked', ids: [] },
                  qqmusic: { state: 'unavailable', ids: [] },
                  kuwo: { state: 'not_searched' },
                },
              },
            },
          ],
        },
        { status: 201 },
      ),
    )
    const ids = createAirMetaPlatformTrackIds(createMetadataCloud(origin, send, Date.now, { onBusy }))
    await expect(ids.forSong('am-song')).resolves.toEqual({
      netease: { state: 'checked', trackIds: [] },
      qqmusic: { state: 'unavailable', trackIds: [], retryAfterSeconds: 47 },
      kuwo: { state: 'pending', trackIds: [], retryAfterSeconds: 47 },
    })
    expect(onBusy).not.toHaveBeenCalled()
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
