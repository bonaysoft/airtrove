import { describe, expect, it, vi } from 'vitest'
import { createAirMetaMusicCharts } from './airmeta-music-charts'

const origin = 'https://airmeta.test'
const imageUrl = 'https://cdn.test/artist.jpg'
const artist = {
  source: 'deezer',
  type: 'artist',
  id: '399',
  rank: 1,
  title: null,
  artist: 'Radiohead',
  imageUrl,
  musicbrainz: { artist: 'mbid', releaseGroup: null, recording: null },
  airmeta: { artist: 'mb-mbid', album: null, song: null },
}

describe('AirMeta charts', () => {
  it('reads the selected Deezer artist chart with its photos and links [spec: music/discover/charts-by-genre]', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        items: [artist, { ...artist, id: '400', artist: null, musicbrainz: null, airmeta: null, imageUrl: null }],
        pagination: { page: 2, pageSize: 20, total: 25, totalPages: 2 },
      }),
    )
    const { deezer } = createAirMetaMusicCharts(origin, fetch)
    expect(
      await deezer.chart({ kind: 'artists', genreId: 152, page: 2, pageSize: 20, language: 'zh-CN' }),
    ).toMatchObject({
      results: [
        { title: 'Radiohead', artist: null, pageKey: 'airmeta:artist:mb-mbid', thumbnailUrl: imageUrl },
        { title: '400', pageKey: 'deezer:artist:400', thumbnailUrl: null },
      ],
      page: 2,
      totalResults: 25,
      totalPages: 2,
    })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL('/api/music/charts/deezer-artists?genre=152&page=2&pageSize=20&lang=zh-CN', origin),
      expect.any(Object),
    )
  })

  it('reads Apple songs using the lowercase storefront and keeps the source ID when the recording is missing', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        items: [
          {
            ...artist,
            source: 'applemusic',
            type: 'track',
            title: 'Creep',
            artist: 'Radiohead',
            imageUrl: 'https://cdn.test/100x100bb.jpg',
          },
        ],
        pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
      }),
    )
    const { appleMusic } = createAirMetaMusicCharts(origin, fetch)
    expect(await appleMusic.chart({ kind: 'songs', country: 'US', page: 1, pageSize: 50 })).toMatchObject({
      results: [{ pageKey: 'applemusic:track:399', thumbnailUrl: 'https://cdn.test/400x400bb.jpg' }],
    })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL('/api/music/charts/applemusic-tracks?country=us&page=1&pageSize=50', origin),
      expect.any(Object),
    )
  })

  it('reads Spotify standings and ListenBrainz releases with one request per list [spec: music/discover/charts-by-genre]', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        items: [
          { ...artist, source: 'spotify', type: 'track', standing: { days: 2 }, musicbrainz: null, airmeta: null },
          {
            ...artist,
            source: 'listenbrainz',
            type: 'album',
            musicbrainz: null,
            airmeta: null,
            releaseDate: '2025-03-01',
            releaseType: 'ep',
            releaseMbid: '399',
            listenCount: 24,
          },
        ],
        pagination: { page: 1, total: 2, totalPages: 1 },
      }),
    )
    const { spotify, listenBrainz } = createAirMetaMusicCharts(origin, fetch)
    expect(await spotify.chart({ country: 'jp', page: 1, pageSize: 20 })).toMatchObject({
      results: [
        { rank: 1, mediaKey: 'kworb:track:399', pageKey: 'spotify:track:399', standing: { days: 2 } },
        {
          pageKey: 'musicbrainz:release:399',
          releaseDate: '2025-03-01',
          releaseType: 'ep',
          releaseMbid: '399',
          listenCount: 24,
        },
      ],
    })
    await listenBrainz.chart({ range: 'all_time', kind: 'albums', page: 1, pageSize: 20 })
    expect(fetch.mock.calls).toEqual([
      [new URL('/api/music/charts/spotify-songs?country=jp&page=1&pageSize=20', origin), expect.any(Object)],
      [new URL('/api/music/charts/listenbrainz-albums?range=all_time&page=1&pageSize=20', origin), expect.any(Object)],
    ])
  })

  it('opens a chart entry at its AirMeta page, and an unidentified ListenBrainz song at the AirMeta song of its recording', async () => {
    const recording = 'BB417A2D-761D-4BE5-B8B2-6445F1237844'
    const fetch = vi.fn(async () =>
      Response.json({
        items: [
          { ...artist, type: 'album', airmeta: { artist: 'mb-mbid', album: 'am-1', song: null } },
          { ...artist, source: 'listenbrainz', type: 'track', id: recording, musicbrainz: null, airmeta: null },
        ],
        pagination: { page: 1, total: 2, totalPages: 1 },
      }),
    )
    const { listenBrainz } = createAirMetaMusicCharts(origin, fetch)
    expect(await listenBrainz.chart({ range: 'all_time', kind: 'tracks', page: 1, pageSize: 20 })).toMatchObject({
      results: [{ pageKey: 'airmeta:album:am-1' }, { pageKey: `airmeta:song:mb-${recording.toLowerCase()}` }],
    })
  })

  it('maps Apple album names and Deezer placeholders', async () => {
    const fetch = vi.fn(async (url: URL) => {
      const source = url.pathname.split('/')[4]?.split('-')[0]
      return Response.json({
        items: [
          { ...artist, source, type: 'album', title: 'Album - EP', imageUrl: 'https://cdn.test/images/cover//500.jpg' },
        ],
        pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
      })
    })
    const { appleMusic, deezer } = createAirMetaMusicCharts(undefined, fetch as typeof globalThis.fetch)
    expect(await appleMusic.chart({ kind: 'albums', country: 'us', page: 1, pageSize: 50 })).toMatchObject({
      results: [{ title: 'Album', releaseType: 'ep', imageUrl: null }],
    })
    expect(await deezer.newReleases({ page: 1, pageSize: 50 })).toMatchObject({
      results: [{ title: 'Album - EP', releaseType: 'album', imageUrl: null }],
    })
  })

  it('reports unsuccessful chart reads as provider errors', async () => {
    const fetch = vi.fn(async () => new Response('unavailable', { status: 503 }))
    const { deezer, appleMusic } = createAirMetaMusicCharts(origin, fetch)
    await expect(deezer.newReleases({ page: 1, pageSize: 50 })).rejects.toMatchObject({ code: 'DEEZER_FAILED' })
    await expect(appleMusic.chart({ kind: 'albums', country: 'ca', page: 1, pageSize: 50 })).rejects.toMatchObject({
      code: 'APPLE_MUSIC_FAILED',
    })
  })

  it('uses the composed editorial chart and preserves AirMeta Retry-After', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '37' } }))
    const { deezer } = createAirMetaMusicCharts(origin, fetch)
    await expect(deezer.newReleases({ page: 1, pageSize: 50 })).rejects.toMatchObject({ retryAfterSeconds: 37 })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL('/api/music/charts/deezer-new-releases?genre=0&page=1&pageSize=50', origin),
      expect.any(Object),
    )
  })
})
