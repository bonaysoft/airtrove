import { describe, expect, it, vi } from 'vitest'
import { createAirMetaMusicDetail } from './airmeta-music-detail'

const root = 'https://airmeta.test'
const id = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const canonical = 'a74b1b7f-71a5-4011-9441-d0b5e4122712'
const images = { imageUrl: null, thumbnailUrl: null }
const detail = { ...images, requestedId: id, degraded: false, fallbackImageUrl: 'https://covers.test/front' }
const credit = { mbid: id, name: 'Artist', joinPhrase: '' }
const edition = { mbid: id, title: 'Edition', date: '2000-01', country: 'GB', status: 'Official' }

function fixture(body: unknown) {
  const fetch = vi.fn(async (_url: URL | RequestInfo) => Response.json(body))
  return { provider: createAirMetaMusicDetail(root, fetch), fetch }
}

describe('AirMeta music detail', () => {
  it('reads the album and maps its preferred edition, covers, discs and tracks', async () => {
    const { provider, fetch } = fixture({
      ...detail,
      releaseGroup: canonical,
      title: 'Album',
      aliases: [{ name: 'Album (Deluxe)', locale: null, primary: null, type: 'Release group name' }],
      disambiguation: 'debut',
      artist: 'Artist',
      names: [{ value: '专辑' }],
      artists: [{ ...credit, names: [{ value: '歌手' }] }],
      firstReleaseDate: '2000',
      primaryType: 'Album',
      secondaryTypes: [],
      genres: ['rock'],
      preferredRelease: { ...edition, barcode: '1', formats: ['CD'] },
      editions: [edition],
      backImageUrl: 'https://covers.test/back',
      discs: [{ discNumber: null, title: 'Disc one', format: 'CD' }],
      tracks: [
        {
          position: 1,
          discNumber: 1,
          title: 'Song',
          names: [{ value: '歌曲' }],
          artists: [credit],
          recording: id,
          length: 1234,
        },
        { position: null, discNumber: 2, title: 'Bonus', recording: id, length: null },
        { position: null, discNumber: null, title: 'Hidden', recording: id, length: null },
      ],
    })
    await expect(provider.album(id.toUpperCase())).resolves.toMatchObject({
      mbid: canonical,
      releaseYear: '2000',
      aliases: [{ name: 'Album (Deluxe)', locale: null, primary: false, type: 'Release group name' }],
      disambiguation: 'debut',
      names: [{ value: '专辑' }],
      artists: [{ id, name: 'Artist', names: [{ value: '歌手' }] }],
      preferredRelease: { mbid: id, barcode: '1' },
      media: [
        {
          position: 1,
          trackCount: 2,
          tracks: [
            expect.objectContaining({ names: [{ value: '歌曲' }], artists: [{ id, name: 'Artist', joinPhrase: '' }] }),
            expect.anything(),
          ],
        },
        { position: 2, trackCount: 1 },
      ],
      coverArt: { frontUrl: detail.fallbackImageUrl, backUrl: 'https://covers.test/back' },
    })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL(`/api/music/albums/${id.toUpperCase()}`, root),
      expect.any(Object),
    )
  })

  it('maps an album without an edition and a song without an album', async () => {
    const { provider } = fixture({
      ...detail,
      degraded: true,
      releaseGroup: canonical,
      title: 'Album',
      aliases: [],
      disambiguation: null,
      artist: '',
      artists: [],
      firstReleaseDate: null,
      primaryType: null,
      secondaryTypes: [],
      genres: [],
      preferredRelease: null,
      editions: [],
      backImageUrl: null,
      discs: [],
      tracks: [],
      recording: canonical,
      length: null,
      isrcs: [],
      album: null,
    })
    await expect(provider.album(id)).resolves.toMatchObject({ degraded: true, preferredRelease: null, media: [] })
    await expect(provider.recording(id)).resolves.toMatchObject({ album: null })
  })

  it('reads a recording with its canonical album and a thumbnail', async () => {
    const { provider, fetch } = fixture({
      ...detail,
      imageUrl: 'https://covers.test/large',
      thumbnailUrl: 'https://covers.test/small',
      recording: canonical,
      title: 'Song',
      artists: [credit],
      length: 1234,
      isrcs: ['ABC'],
      album: { releaseGroup: id, title: 'Album', year: 2000 },
    })
    await expect(provider.recording(id)).resolves.toMatchObject({
      mediaKey: `musicbrainz:recording:${canonical}`,
      artists: [{ id }],
      durationMs: 1234,
      album: { releaseYear: '2000', coverArt: { frontThumbnailUrl: 'https://covers.test/small' } },
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('reads the localized header and preserves unlinked similar artists', async () => {
    const { provider, fetch } = fixture({
      ...detail,
      mbid: canonical,
      name: 'Artist',
      type: 'Group',
      country: 'GB',
      disambiguation: null,
      beginYear: 1990,
      endYear: null,
      genres: [],
      imageSource: null,
      backgroundUrl: null,
      biography: null,
      links: { deezerId: '42', wikidataId: null },
      members: [{ mbid: canonical, name: 'Member', beginYear: 1985, endYear: null, ended: false }],
      groups: [],
      listens: { listenCount: 500, listenerCount: 12 },
      items: [{ ...images, name: 'Other', mbid: null, deezerId: '43' }],
    })
    await expect(provider.artist(id, 'zh-CN')).resolves.toMatchObject({
      mbid: canonical,
      requestedId: id,
      beginYear: '1990',
      endYear: null,
      sourceLinks: { deezerId: '42' },
      members: [{ mediaKey: `musicbrainz:artist:${canonical}`, name: 'Member', beginYear: 1985, ended: false }],
      groups: [],
      listens: { listenCount: 500, listenerCount: 12 },
    })
    await expect(provider.similar(id)).resolves.toMatchObject([{ mbid: null, name: 'Other' }])
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${root}/api/music/artists/${id}?lang=zh-CN`,
      `${root}/api/music/artists/${id}/similar-artists`,
    ])
  })

  it("reads the artist's most listened songs in order, with their covers [spec: music/artists/top-songs]", async () => {
    const song = (recording: string, title: string, listenCount: number) => ({
      recording,
      title,
      artist: 'Radiohead',
      length: 262426,
      listenCount,
      listenerCount: null,
      release: { mbid: canonical, title: 'OK Computer' },
      imageUrl: `https://coverartarchive.org/release/${recording}/front-500.jpg`,
      thumbnailUrl: `https://coverartarchive.org/release/${recording}/front-250.jpg`,
    })
    const { provider, fetch } = fixture({
      mbid: canonical,
      requestedId: id,
      degraded: false,
      items: [
        song(id, 'Karma Police', 30),
        { ...song(canonical, 'Creep', 20), release: null, imageUrl: null, thumbnailUrl: null },
      ],
    })
    await expect(provider.topTracks(id)).resolves.toEqual([
      {
        mediaKey: `musicbrainz:recording:${id}`,
        title: 'Karma Police',
        artist: 'Radiohead',
        durationMs: 262426,
        listenCount: 30,
        albumTitle: 'OK Computer',
        coverUrl: `https://coverartarchive.org/release/${id}/front-500.jpg`,
        thumbnailUrl: `https://coverartarchive.org/release/${id}/front-250.jpg`,
      },
      expect.objectContaining({ title: 'Creep', albumTitle: null, coverUrl: null, thumbnailUrl: null }),
    ])
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${root}/api/music/artists/${id}/recordings`)
  })

  it('keeps Deezer artwork returned for the recording album', async () => {
    const { provider } = fixture({
      ...detail,
      coverSource: 'deezer',
      imageUrl: 'https://deezer.test/large',
      thumbnailUrl: 'https://deezer.test/small',
      recording: canonical,
      title: 'Song',
      artists: [],
      length: null,
      isrcs: [],
      album: { releaseGroup: id, title: 'Album', year: null },
    })
    await expect(provider.recording(id)).resolves.toMatchObject({
      album: { coverArt: { frontUrl: 'https://deezer.test/large', frontThumbnailUrl: 'https://deezer.test/small' } },
    })
  })

  it.each([404, 429, 502])('maps HTTP %s', async (status) => {
    const provider = createAirMetaMusicDetail(
      root,
      async () => new Response(null, { status, headers: { 'Retry-After': '30' } }),
    )
    await expect(provider.album(id)).rejects.toMatchObject(status === 429 ? { retryAfterSeconds: 30 } : { status })
  })

  it.each([
    ['a null body', null],
    ['a response for a different requested ID', { ...detail, requestedId: canonical }],
  ])('rejects %s', async (_case, body) => {
    await expect(fixture(body).provider.album(id)).rejects.toMatchObject({ status: 502 })
  })
})

it('reads one release by its own identifier and preserves its track numbering and ISRCs', async () => {
  const { provider, fetch } = fixture({
    ...detail,
    releaseGroup: canonical,
    title: 'Album',
    aliases: [],
    disambiguation: null,
    artist: 'Artist',
    artists: [credit],
    firstReleaseDate: '2000',
    primaryType: 'Album',
    secondaryTypes: [],
    genres: [],
    preferredRelease: { ...edition, barcode: null, formats: ['CD'] },
    editions: [edition],
    backImageUrl: null,
    discs: [{ discNumber: 1, title: null, format: 'CD' }],
    tracks: [
      { position: 1, discNumber: 1, title: 'Song', recording: canonical, length: 1000, number: 'A1', isrcs: ['ABC'] },
    ],
  })
  await expect(provider.album(id, 'release')).resolves.toMatchObject({
    mediaKey: `musicbrainz:release:${id}`,
    releaseGroupMbid: canonical,
    media: [{ tracks: [{ number: 'A1', isrcs: ['ABC'] }] }],
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`/api/music/releases/${id}`, root), expect.any(Object))
})

it('reads edition pages with upstream totals and fields', async () => {
  const { provider, fetch } = fixture({
    requestedId: id,
    items: [{ ...edition, barcode: '1', formats: ['CD'] }],
    pagination: { page: 2, total: 21, totalPages: 2 },
  })
  await expect(provider.editions(`musicbrainz:release-group:${id}`, 2, 20)).resolves.toMatchObject({
    results: [{ mediaKey: `musicbrainz:release:${id}`, barcode: '1', formats: ['CD'] }],
    page: 2,
    totalPages: 2,
    totalResults: 21,
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    new URL(`/api/music/albums/${id}/editions?page=2&pageSize=20`, root),
    expect.any(Object),
  )
  await expect(provider.editions(`musicbrainz:release:${id}`, 2, 20)).rejects.toMatchObject({ status: 400 })
})

it('sends known facts to the recording matcher and accepts a definite miss', async () => {
  const { provider, fetch } = fixture({ musicbrainz: { recording: id, releaseGroup: canonical } })
  const input = { title: 'Title & title', artist: 'Artist', album: 'Album', durationMs: 180000 }
  await expect(provider.match(input)).resolves.toEqual({ recording: id, releaseGroup: canonical })
  expect(String(fetch.mock.calls[0]?.[0])).toBe(
    `${root}/api/lookup/recording-matches?title=Title+%26+title&artist=Artist&album=Album&durationMs=180000`,
  )
  fetch.mockResolvedValueOnce(Response.json({ musicbrainz: null }))
  await expect(provider.match({ title: 'Other', artist: null, album: null, durationMs: null })).resolves.toBeNull()
  fetch.mockRejectedValueOnce(new TypeError('Network down'))
  await expect(provider.match(input)).rejects.toMatchObject({ status: 502 })
})
