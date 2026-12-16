import { MetadataBusyError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import { MusicProviderError } from '../ports'
import { createAirMetaArtistAlbums } from './airmeta-artist-albums'
import type { components } from './airmeta-openapi'

const origin = 'https://airmeta.test'
const mbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const kidA = 'b1392450-e666-3926-a536-22c65f834433'
const artistId = `mb-${mbid}`
const discography: components['schemas']['ArtistAlbums'] = {
  requestedId: artistId,
  airmetaId: artistId,
  identity: { id: artistId, kind: 'artist', aliases: [], source: 'musicbrainz', upstream: true, externalIds: [] },
  artist: { mbid, airmetaId: artistId, name: 'Radiohead', imageUrl: 'https://cdn.test/radiohead.jpg', deezerId: '399' },
  items: [
    {
      releaseGroup: kidA,
      airmetaId: `mb-${kidA}`,
      title: 'Kid A',
      aliases: [{ name: 'KID A', locale: null, primary: null, type: 'Search hint' }],
      disambiguation: 'studio album',
      primaryType: 'Album',
      secondaryTypes: [],
      appearance: false,
      listenCount: 15086135,
      firstReleaseDate: '2000-10-02',
      artist: 'Radiohead',
      imageUrl: 'https://cdn.test/kid-a-xl.jpg',
      thumbnailUrl: null,
      fallbackImageUrl: 'https://coverartarchive.org/release-group/kid-a/front-250',
      coverSource: 'deezer',
      deezer: { albumId: '1' },
    },
    {
      releaseGroup: 'c3a58e2b-4b9c-3a8d-9a8e-2f1c8c1b3d10',
      airmetaId: 'mb-c3a58e2b-4b9c-3a8d-9a8e-2f1c8c1b3d10',
      title: 'Airbag / How Am I Driving?',
      aliases: [],
      disambiguation: null,
      primaryType: 'EP',
      secondaryTypes: [],
      appearance: false,
      listenCount: null,
      firstReleaseDate: null,
      artist: 'Radiohead',
      imageUrl: null,
      thumbnailUrl: null,
      fallbackImageUrl: null,
      coverSource: null,
      deezer: null,
    },
    {
      releaseGroup: '5d5c1f7c-4a7b-4f43-9a55-3f0f6b8c3f11',
      airmetaId: 'mb-5d5c1f7c-4a7b-4f43-9a55-3f0f6b8c3f11',
      title: 'I Might Be Wrong: Live Recordings',
      aliases: [],
      disambiguation: null,
      primaryType: 'Album',
      secondaryTypes: ['Live'],
      appearance: false,
      listenCount: 120,
      firstReleaseDate: '2001-11-12',
      artist: 'Radiohead',
      imageUrl: null,
      thumbnailUrl: null,
      fallbackImageUrl: null,
      coverSource: null,
      deezer: null,
    },
    {
      releaseGroup: '6e6d2f8d-5b8c-4054-8b66-4f1f7c9d4a22',
      airmetaId: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
      title: 'Help!',
      aliases: [],
      disambiguation: null,
      primaryType: null,
      secondaryTypes: ['Compilation'],
      appearance: true,
      listenCount: null,
      firstReleaseDate: '1995-09-09',
      artist: 'Various Artists',
      imageUrl: null,
      thumbnailUrl: null,
      fallbackImageUrl: null,
      coverSource: null,
      deezer: null,
    },
  ],
  pagination: { page: 1, pageSize: 500, total: 4, totalPages: 1 },
}
const unidentified = { ...discography.items[1], releaseGroup: null, airmetaId: null, title: 'Not identified yet' }

describe('AirMeta artist albums', () => {
  it.each([
    'netease',
    'qqmusic',
    'kugou',
    'kuwo',
  ])('reads %s covers [spec: music/library/catalog-artwork]', async (coverSource) => {
    const release = { ...discography.items[0], coverSource, deezer: null }
    const fetch = async () => Response.json({ ...discography, items: [release] })
    const result = await createAirMetaArtistAlbums(origin, fetch).read(artistId)
    expect(result.albums).toMatchObject([{ albumId: release.airmetaId, coverArt: { frontUrl: release.imageUrl } }])
  })

  it("reads an artist's whole discography with each release's kind, listens and cover in one request [spec: music/artists/discography]", async () => {
    const fetch = vi.fn(async () => Response.json({ ...discography, items: [...discography.items, unidentified] }))
    const result = await createAirMetaArtistAlbums(origin, fetch).read(artistId)

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL(`/api/music/artists/${artistId}/albums`, origin),
      expect.any(Object),
    )
    expect(result.albums).toHaveLength(4)
    expect(result.photoUrl).toBe('https://cdn.test/radiohead.jpg')
    expect(result.albums).toMatchObject([
      {
        mediaKey: `airmeta:album:mb-${kidA}`,
        albumId: `mb-${kidA}`,
        title: 'Kid A',
        releaseYear: '2000',
        primaryType: 'Album',
        secondaryTypes: [],
        appearance: false,
        listenCount: 15086135,
        coverArt: { frontUrl: 'https://cdn.test/kid-a-xl.jpg', frontThumbnailUrl: 'https://cdn.test/kid-a-xl.jpg' },
        fallbackImageUrl: 'https://coverartarchive.org/release-group/kid-a/front-250',
      },
      { primaryType: 'EP', releaseYear: null, coverArt: { frontThumbnailUrl: null }, fallbackImageUrl: null },
      { primaryType: 'Album', secondaryTypes: ['Live'], listenCount: 120 },
      {
        mediaKey: 'airmeta:album:am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
        primaryType: null,
        secondaryTypes: ['Compilation'],
        appearance: true,
        artist: 'Various Artists',
      },
    ])
  })

  it('turns a 429 from AirMeta into a busy error', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
    await expect(createAirMetaArtistAlbums(origin, fetch).read(artistId)).rejects.toBeInstanceOf(MetadataBusyError)
  })

  it.each([
    ['a failed request', () => new Response('down', { status: 500 })],
    ['a malformed body', () => new Response('not json')],
    ['another artist', () => Response.json({ ...discography, requestedId: `mb-${kidA}` })],
  ])('rejects %s', async (_, respond) => {
    const fetch = vi.fn(async () => respond())
    await expect(createAirMetaArtistAlbums(origin, fetch).read(artistId)).rejects.toBeInstanceOf(MusicProviderError)
  })
})
