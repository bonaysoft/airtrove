import { MetadataBusyError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import { describe, expect, it, vi } from 'vitest'
import { MusicProviderError } from '../ports'
import type { Deps } from './deps'
import { essentialAlbums, getMusicArtistPage } from './music-artist'

const requested = 'mb-a74b1b7f-71a5-4011-9441-d0b5e4122711'
const canonical = 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4'

function fixture(providers: string[], proxy = true) {
  const artist = vi.fn(async () => ({
    id: canonical,
    name: 'Radiohead',
    photoUrl: 'https://example.org/photo.jpg',
    imageSource: 'deezer',
    backgroundUrl: 'https://example.org/background.jpg',
    biography: { summary: 'Biography', url: 'https://example.org/bio' },
  }))
  const similar = vi.fn(async () => [{ id: null, deezerId: '1', name: 'Other' }])
  const topTracks = vi.fn(async () => [{ mediaKey: 'airmeta:song:mb-karma', title: 'Karma Police' }])
  const discography = vi.fn(async () => ({ albums: [] as unknown[], photoUrl: null as string | null }))
  const legacy = vi.fn(async () => ({ name: 'Radiohead' }))
  const deps = {
    mediaSourcesRepo: {
      findEnabled: async () =>
        proxy
          ? { options: { connection: 'proxy' }, credentials: {} }
          : { options: { connection: 'direct' }, credentials: {} },
    },
    metadataCloud: {
      providers: async () => providers,
      baseUrl: (id: string) => `https://airmeta.test/api/mirrors/${id}`,
    },
    metadataSettingsRepo: { listAddons: async () => [] },
    siteSettings: createMemorySiteSettings(),
    userSettings: { get: async () => 'zh-CN' },
    artistAlbums: { read: discography },
    musicDetail: { artist, similar, topTracks },
    musicProvider: { artist: legacy },
  } as unknown as Deps
  return { deps, artist, similar, topTracks, discography, legacy }
}

describe('composed artist page', () => {
  it('uses the requested ID for the header and the canonical ID for the shelves', async () => {
    const { deps, artist, similar, discography } = fixture(['musicbrainz', 'fanart'])
    const page = await getMusicArtistPage(deps, `airmeta:artist:${requested}`, 'member')
    expect(artist).toHaveBeenCalledOnce()
    expect(artist).toHaveBeenCalledWith(requested, 'zh-CN')
    expect(similar).toHaveBeenCalledWith(canonical)
    expect(discography).toHaveBeenCalledWith(canonical)
    expect(page).toMatchObject({
      id: canonical,
      photoUrl: expect.any(String),
      backgroundUrl: expect.any(String),
      biography: expect.any(Object),
      similarArtists: [{ id: null }],
    })
  })

  it('keeps composed artwork and biography when fanart.tv is unavailable', async () => {
    const { deps, similar } = fixture(['musicbrainz'])
    await expect(getMusicArtistPage(deps, `airmeta:artist:${requested}`)).resolves.toMatchObject({
      photoUrl: expect.any(String),
      backgroundUrl: null,
      biography: expect.any(Object),
      similarArtists: [{ id: null }],
    })
    expect(similar).toHaveBeenCalledWith(canonical)
  })

  it('keeps the artist page when similar artists fail and propagates AirMeta cooldowns', async () => {
    const { deps, similar, discography } = fixture(['musicbrainz'])
    const key = `airmeta:artist:${requested}`
    similar.mockRejectedValueOnce(new MusicProviderError('Similar artists unavailable', 502, 'MUSIC_DETAIL_FAILED'))
    await expect(getMusicArtistPage(deps, key)).resolves.toMatchObject({
      name: 'Radiohead',
      biography: expect.any(Object),
      similarArtists: [],
    })
    expect(discography).toHaveBeenCalledWith(canonical)

    const busy = new MetadataBusyError(30)
    similar.mockRejectedValueOnce(busy)
    await expect(getMusicArtistPage(deps, key)).rejects.toBe(busy)
  })

  it('composes artist pages with AirMeta and rejects malformed IDs', async () => {
    const { deps, artist, legacy } = fixture([], false)
    await getMusicArtistPage(deps, `airmeta:artist:${requested}`)
    expect(legacy).not.toHaveBeenCalled()
    expect(artist).toHaveBeenCalledOnce()
    await expect(getMusicArtistPage(deps, 'invalid')).rejects.toMatchObject({ status: 400 })
    await expect(
      getMusicArtistPage(deps, 'musicbrainz:artist:a74b1b7f-71a5-4011-9441-d0b5e4122711'),
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe('top songs', () => {
  it('lists them from one read with the canonical ID, and leaves them out when AirMeta cannot rank them [spec: music/artists/top-songs]', async () => {
    const { deps, topTracks } = fixture(['musicbrainz'])
    const key = `airmeta:artist:${requested}`
    await expect(getMusicArtistPage(deps, key)).resolves.toMatchObject({ topTracks: [{ title: 'Karma Police' }] })
    expect(topTracks).toHaveBeenCalledExactlyOnceWith(canonical)

    topTracks.mockRejectedValueOnce(new MusicProviderError('Top tracks unavailable', 502, 'MUSIC_DETAIL_FAILED'))
    await expect(getMusicArtistPage(deps, key)).resolves.toMatchObject({ name: 'Radiohead', topTracks: [] })

    const busy = new MetadataBusyError(30)
    topTracks.mockRejectedValueOnce(busy)
    await expect(getMusicArtistPage(deps, key)).rejects.toBe(busy)
  })
})

describe('essential albums [spec: music/artists/essential-albums]', () => {
  const release = (
    title: string,
    listenCount: number | null,
    kind: { primaryType?: string; secondaryTypes?: string[]; appearance?: boolean } = {},
  ) =>
    ({
      title,
      listenCount,
      primaryType: kind.primaryType ?? 'Album',
      secondaryTypes: kind.secondaryTypes ?? [],
      appearance: kind.appearance ?? false,
    }) as never

  it('are up to six of the studio albums ListenBrainz counts, most listened first', async () => {
    const studio = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((title, index) => release(title, (index + 1) * 10))
    const { deps, discography } = fixture(['musicbrainz'])
    discography.mockResolvedValueOnce({ albums: [release('uncounted', null), ...studio], photoUrl: null })
    const page = await getMusicArtistPage(deps, `airmeta:artist:${requested}`)
    expect(page.essentialAlbums?.map((album) => album.title)).toEqual(['g', 'f', 'e', 'd', 'c', 'b'])
  })

  it('never include compilations, live albums, singles, EPs or releases led by another artist', () => {
    const albums = essentialAlbums([
      release('Compilation', 900, { secondaryTypes: ['Compilation'] }),
      release('Live', 800, { secondaryTypes: ['Live'] }),
      release('Single', 700, { primaryType: 'Single' }),
      release('EP', 600, { primaryType: 'EP' }),
      release('Guest', 500, { appearance: true }),
      release('Studio', 1),
    ])
    expect(albums.map((album) => album.title)).toEqual(['Studio'])
  })
})
