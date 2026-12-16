import { airMetaKey } from '@shared/media-key'
import { z } from 'zod'
import type { ArtistAlbumsProvider } from '../ports'
import { MusicProviderError } from '../ports'
import { musicArtworkCatalogs, readAirMetaAnswer } from './airmeta-covers'
import { answersAddress, musicBrainzAliases, namesWithAliases, readsAirMeta } from './airmeta-names'
import type { components } from './airmeta-openapi'
import { AIRMETA_ORIGIN, throwIfMetadataBusy } from './metadata-cloud'

const nullableUrl = z.string().url().nullable()
const discography = readsAirMeta<components['schemas']['ArtistAlbums']>()(
  z.object({
    requestedId: z.string(),
    artist: z.object({
      airmetaId: z.string().nullable(),
      name: z.string(),
      imageUrl: nullableUrl,
      deezerId: z.string().nullable(),
    }),
    items: z
      .array(
        z.object({
          airmetaId: z.string().nullable(),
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
          coverSource: z.enum(['deezer', ...musicArtworkCatalogs]).nullable(),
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
    async read(artistId) {
      const url = new URL(`/api/music/artists/${encodeURIComponent(artistId)}/albums`, origin)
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
      const body = await readAirMetaAnswer(response, url).catch(() => null)
      const parsed = discography.safeParse(body)
      if (!parsed.success || !answersAddress(body, artistId))
        throw new MusicProviderError('Invalid artist albums response', 502, 'ARTIST_ALBUMS_FAILED')
      const { artist, items } = parsed.data
      return {
        name: artist.name,
        photoUrl: artist.imageUrl,
        albums: items
          .flatMap(({ airmetaId, ...item }) => (airmetaId ? [{ ...item, airmetaId }] : []))
          .map((item) => ({
            mediaKey: airMetaKey('album', item.airmetaId),
            albumId: item.airmetaId,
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
