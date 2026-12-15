import { buildMusicBrainzMediaKey } from '@shared/media-key'
import { z } from 'zod'
import type { ArtistAlbumsProvider } from '../ports'
import { MusicProviderError } from '../ports'
import { musicBrainzAliases, namesWithAliases, readsAirMeta } from './airmeta-names'
import type { components } from './airmeta-openapi'
import { AIRMETA_ORIGIN, throwIfMetadataBusy } from './metadata-cloud'

const nullableUrl = z.string().url().nullable()
const discography = readsAirMeta<components['schemas']['ArtistAlbums']>()(
  z.object({
    artist: z.object({
      mbid: z.string().uuid(),
      name: z.string(),
      imageUrl: nullableUrl,
      deezerId: z.string().nullable(),
    }),
    items: z
      .array(
        z.object({
          releaseGroup: z.string().uuid(),
          title: z.string(),
          aliases: musicBrainzAliases,
          disambiguation: z.string().nullable(),
          primaryType: z.string().nullable(),
          secondaryTypes: z.array(z.string()),
          appearance: z.boolean(),
          listenCount: z.number().int().nonnegative().nullable(),
          firstReleaseDate: z.string().nullable(),
          artist: z.string(),
          imageUrl: nullableUrl,
          thumbnailUrl: nullableUrl,
          fallbackImageUrl: nullableUrl,
          coverSource: z.literal('deezer').nullable(),
          deezer: z.object({ albumId: z.string() }).nullable(),
        }),
      )
      .max(500),
  }),
)

export function createAirMetaArtistAlbums(
  origin = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
): ArtistAlbumsProvider {
  return {
    async read(mbid) {
      const url = new URL(`/api/music/artists/${encodeURIComponent(mbid)}/albums`, origin)
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      })
      await throwIfMetadataBusy(response, url, origin)
      if (!response.ok) {
        await response.body?.cancel()
        throw new MusicProviderError(
          `Artist albums could not be read (${response.status})`,
          response.status === 404 ? 404 : 502,
          'ARTIST_ALBUMS_FAILED',
        )
      }
      const parsed = discography.safeParse(await response.json().catch(() => null))
      if (!parsed.success || parsed.data.artist.mbid.toLowerCase() !== mbid.toLowerCase())
        throw new MusicProviderError('Invalid artist albums response', 502, 'ARTIST_ALBUMS_FAILED')
      const { artist, items } = parsed.data
      return {
        name: artist.name,
        photoUrl: artist.imageUrl,
        albums: items.map((item) => ({
          mediaKey: buildMusicBrainzMediaKey('release-group', item.releaseGroup),
          provider: 'musicbrainz',
          resourceType: 'release-group',
          mbid: item.releaseGroup,
          releaseGroupMbid: item.releaseGroup,
          title: item.title,
          names: namesWithAliases([], item.aliases),
          artist: item.artist,
          artists: [],
          firstReleaseDate: item.firstReleaseDate,
          releaseDate: item.firstReleaseDate,
          releaseYear: item.firstReleaseDate?.slice(0, 4) ?? null,
          country: null,
          primaryType: item.primaryType,
          secondaryTypes: item.secondaryTypes,
          appearance: item.appearance,
          listenCount: item.listenCount,
          disambiguation: item.disambiguation,
          coverArt: {
            frontUrl: item.imageUrl,
            frontThumbnailUrl: item.thumbnailUrl ?? item.imageUrl,
            backUrl: null,
            backThumbnailUrl: null,
          },
          fallbackImageUrl: item.fallbackImageUrl,
        })),
      }
    },
  }
}
