import { zValidator } from '@hono/zod-validator'
import { boundedCollection, pageRepresentation, problem, setPageLinks } from '@server/kernel/http'
import {
  getMusicArtistPage,
  MusicProviderError,
  musicSearch,
  readMusicAlbum,
  readMusicRecording,
} from '@server/modules/metadata'
import { metadataProblemResponse } from '@server/modules/requests'
import { type AirMetaKind, airMetaIdOf, airMetaKey, parseEditionKey } from '@shared/media-key'
import { isMusicSourceId } from '@shared/music-source'
import type { MusicAlbumDetails } from '@shared/types/metadata'
import { MUSIC_ID_SOURCES, MUSIC_ID_TYPES } from '@shared/types/metadata'
import type { CatalogAlbum, CatalogAlbumEdition } from '@shared/types/views'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { getMusicSourceItem } from '../usecases/music-source-items'
import { readRelatedMusicAlbums } from '../usecases/related-albums'
import { catalogHref, catalogItem, catalogPage } from './catalog-representations'
import type { ViewsEnv } from './env'

const paging = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(60).default(20),
})
const musicSearchText = z.string().trim().min(1).max(256)
const albumQuery = paging
  .extend({
    pageSize: z.coerce.number().int().min(1).max(25).default(20),
    q: musicSearchText.optional(),
    artist: musicSearchText.optional(),
    title: musicSearchText.optional(),
    genre: z.enum(['rock', 'jazz', 'electronic', 'hip-hop', 'classical', 'pop', 'metal']).optional(),
    releaseType: z.enum(['album', 'ep', 'single']).default('album'),
    year: z
      .string()
      .regex(/^(19|20)\d{2}$/)
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.q || value.artist || value.title || value.genre || value.year,
    'At least one album search field is required',
  )
const keySchema = (kind: AirMetaKind) =>
  z
    .string()
    .trim()
    .refine((value) => airMetaIdOf(value, kind) !== null, `An AirMeta ${kind} identifier is required`)
const editionKeySchema = z
  .string()
  .trim()
  .refine((value) => parseEditionKey(value) !== null, 'An album edition identifier is required')
const albumParams = z.object({ mediaKey: keySchema('album') })
const albumView = z.object({
  edition: z.enum(['embed', 'link']).default('embed'),
  include: z.literal('artist-albums').optional(),
})
const editionParams = z.object({ mediaKey: editionKeySchema })
const discParams = editionParams.extend({ discNumber: z.coerce.number().int().positive() })
const trackParams = discParams.extend({ trackNumber: z.coerce.number().int().positive() })

const nameQuery = z.object({ q: z.string().trim().min(1).max(200) })
const sourceItemParams = z
  .object({ source: z.enum(MUSIC_ID_SOURCES), type: z.enum(MUSIC_ID_TYPES), id: z.string() })
  .refine((value) => isMusicSourceId(value.source, value.id), {
    message: 'Not an id of this music service',
    path: ['id'],
  })

export function registerMusicRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/artists', zValidator('query', nameQuery), async (c) => {
    try {
      const deps = c.get('deps')
      const { items, ...rest } = await musicSearch(deps).artists(c.req.valid('query').q)
      return c.json(boundedCollection(items, rest))
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get('/songs', zValidator('query', nameQuery), async (c) => {
    try {
      const deps = c.get('deps')
      const { items, ...rest } = await musicSearch(deps).songs(c.req.valid('query').q)
      return c.json(boundedCollection(items, rest))
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get(
    '/albums',
    zValidator('query', albumQuery, (result, c) => {
      if (
        !result.success &&
        result.error.issues.some((issue) => issue.code === 'too_big' && issue.origin === 'string')
      ) {
        return c.json({ error: 'Album search text must be at most 256 characters' }, 400)
      }
    }),
    async (c) => {
      try {
        const input = c.req.valid('query')
        const deps = c.get('deps')
        const page = await musicSearch(deps).albums(input)
        return c.json({ ...catalogPage(c, page, input.pageSize), degraded: page.degraded })
      } catch (error) {
        return musicProviderErrorResponse(c, error)
      }
    },
  )

  routes.get('/albums/:mediaKey', zValidator('param', albumParams), zValidator('query', albumView), async (c) => {
    try {
      const mediaKey = c.req.valid('param').mediaKey
      const item = await readMusicAlbum(c.get('deps'), mediaKey)
      if (c.req.valid('query').edition === 'link') return c.json(albumOverviewRepresentation(c, item))
      return c.json(await albumWithRelated(c, item, mediaKey, c.req.valid('query').include))
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get('/albums/:mediaKey/editions', zValidator('param', albumParams), zValidator('query', paging), async (c) => {
    try {
      const { page, pageSize } = c.req.valid('query')
      const albumKey = c.req.valid('param').mediaKey
      const result = await c.get('deps').musicProvider.editions(albumKey, page, pageSize)
      setPageLinks(c, { page, pageSize }, result.totalResults)
      return c.json(
        pageRepresentation(
          result.results.map((edition) => ({
            ...edition,
            links: {
              self: catalogHref(c, `/album-editions/${encodeURIComponent(edition.mediaKey)}`),
              album: catalogHref(c, `/albums/${encodeURIComponent(albumKey)}`),
            },
          })),
          page,
          pageSize,
          result.totalResults,
          result.totalPages,
        ),
      )
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get(
    '/album-editions/:mediaKey',
    zValidator('param', editionParams),
    zValidator('query', albumView),
    async (c) => {
      try {
        const mediaKey = c.req.valid('param').mediaKey
        const item = await readMusicAlbum(c.get('deps'), mediaKey)
        return c.json(await albumWithRelated(c, item, mediaKey, c.req.valid('query').include))
      } catch (error) {
        return musicProviderErrorResponse(c, error)
      }
    },
  )

  routes.get('/album-editions/:mediaKey/discs', zValidator('param', editionParams), async (c) => {
    try {
      const key = c.req.valid('param').mediaKey
      const item = await readMusicAlbum(c.get('deps'), key)
      return c.json(boundedCollection(item.media.map((disc) => discRepresentation(c, key, disc))))
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get('/album-editions/:mediaKey/discs/:discNumber', zValidator('param', discParams), async (c) => {
    try {
      const { mediaKey, discNumber } = c.req.valid('param')
      const item = await readMusicAlbum(c.get('deps'), mediaKey)
      const disc = item.media.find((value) => value.position === discNumber)
      return disc ? c.json(discRepresentation(c, mediaKey, disc)) : problem(c, 404, 'not-found', 'Disc not found')
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get('/album-editions/:mediaKey/discs/:discNumber/tracks', zValidator('param', discParams), async (c) => {
    try {
      const { mediaKey, discNumber } = c.req.valid('param')
      const item = await readMusicAlbum(c.get('deps'), mediaKey)
      const disc = item.media.find((value) => value.position === discNumber)
      if (!disc) return problem(c, 404, 'not-found', 'Disc not found')
      return c.json(boundedCollection(disc.tracks.map((track) => trackRepresentation(c, mediaKey, discNumber, track))))
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get(
    '/album-editions/:mediaKey/discs/:discNumber/tracks/:trackNumber',
    zValidator('param', trackParams),
    async (c) => {
      try {
        const { mediaKey, discNumber, trackNumber } = c.req.valid('param')
        const item = await readMusicAlbum(c.get('deps'), mediaKey)
        const track = item.media
          .find((value) => value.position === discNumber)
          ?.tracks.find((value) => value.position === trackNumber)
        return track
          ? c.json(trackRepresentation(c, mediaKey, discNumber, track))
          : problem(c, 404, 'not-found', 'Track not found')
      } catch (error) {
        return musicProviderErrorResponse(c, error)
      }
    },
  )

  routes.get('/artists/:mediaKey', zValidator('param', z.object({ mediaKey: keySchema('artist') })), async (c) => {
    try {
      const mediaKey = c.req.valid('param').mediaKey
      const artist = await getMusicArtistPage(c.get('deps'), mediaKey, c.get('principal').userId)
      return c.json({
        ...artist,
        links: { self: catalogHref(c, `/artists/${encodeURIComponent(mediaKey)}`) },
        albums: artist.albums.map((album) => catalogItem(c, album)),
        essentialAlbums: artist.essentialAlbums?.map((album) => catalogItem(c, album)),
      })
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get('/music-source-items/:source/:type/:id', zValidator('param', sourceItemParams), async (c) => {
    try {
      const { source, type, id } = c.req.valid('param')
      const item = await getMusicSourceItem(c.get('deps'), source, type, id)
      return c.json({ ...item, links: { self: catalogHref(c, `/music-source-items/${source}/${type}/${id}`) } })
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })

  routes.get('/recordings/:mediaKey', zValidator('param', z.object({ mediaKey: keySchema('song') })), async (c) => {
    try {
      const item = await readMusicRecording(c.get('deps'), c.req.valid('param').mediaKey)
      return c.json({
        ...item,
        links: { self: catalogHref(c, `/recordings/${encodeURIComponent(item.mediaKey)}`) },
        albumEditions: item.albumEditions.map((edition) => ({
          ...edition,
          links: { self: catalogHref(c, `/album-editions/${encodeURIComponent(edition.mediaKey)}`) },
        })),
        album: item.album && {
          ...item.album,
          links: { self: catalogHref(c, `/albums/${encodeURIComponent(item.album.mediaKey)}`) },
        },
      })
    } catch (error) {
      return musicProviderErrorResponse(c, error)
    }
  })
}

async function albumWithRelated(
  c: Context<ViewsEnv>,
  item: MusicAlbumDetails,
  mediaKey: string,
  include?: 'artist-albums',
) {
  const album = albumRepresentation(c, item, mediaKey)
  if (!include) return album
  return { ...album, relatedAlbums: await readRelatedMusicAlbums(c.get('deps'), item) }
}

function albumRepresentation(
  c: Context<ViewsEnv>,
  item: MusicAlbumDetails,
  mediaKey: string,
): CatalogAlbum | CatalogAlbumEdition {
  const {
    detailMediaKey: _detailKey,
    releaseMbid: _releaseId,
    preferredRelease,
    releases: _releases,
    media,
    formats,
    aliases,
    barcode,
    ...summary
  } = item
  const albumKey = airMetaKey('album', item.albumId)
  const edition: CatalogAlbumEdition | null = preferredRelease
    ? {
        ...catalogItem(c, {
          ...summary,
          mediaKey: preferredRelease.mediaKey,
          resourceType: 'edition' as const,
        }),
        title: preferredRelease.title,
        albumMediaKey: albumKey,
        aliases,
        formats,
        barcode,
        status: preferredRelease.status,
        discs: media.map((disc) => discRepresentation(c, preferredRelease.mediaKey, disc)),
        links: {
          self: catalogHref(c, `/album-editions/${encodeURIComponent(preferredRelease.mediaKey)}`),
          album: catalogHref(c, `/albums/${encodeURIComponent(albumKey)}`),
          discs: catalogHref(c, `/album-editions/${encodeURIComponent(preferredRelease.mediaKey)}/discs`),
        },
      }
    : null
  if (parseEditionKey(mediaKey)) {
    if (!edition) throw new MusicProviderError('Album edition metadata is missing.', 502, 'MUSICBRAINZ_REQUEST_FAILED')
    return edition
  }
  return {
    ...catalogItem(c, {
      ...summary,
      mediaKey: albumKey,
      resourceType: 'album' as const,
      releaseDate: item.firstReleaseDate,
      country: null,
    }),
    aliases,
    preferredEdition: edition,
  }
}

function albumOverviewRepresentation(c: Context<ViewsEnv>, item: MusicAlbumDetails): CatalogAlbum {
  const {
    aliases: _aliases,
    media: _media,
    detailMediaKey: _detail,
    releases: _releases,
    releaseMbid: _release,
    preferredRelease,
    barcode: _barcode,
    formats: _formats,
    ...summary
  } = item
  const preferredEditionKey = preferredRelease?.mediaKey
  const album = catalogItem(c, { ...summary, releaseDate: item.firstReleaseDate, country: null })
  return {
    ...album,
    resourceType: 'album',
    aliases: [],
    preferredEdition: null,
    links: preferredEditionKey
      ? {
          ...album.links,
          preferredEdition: catalogHref(c, `/album-editions/${encodeURIComponent(preferredEditionKey)}`),
        }
      : album.links,
  }
}

function discRepresentation(c: Context<ViewsEnv>, key: string, disc: MusicAlbumDetails['media'][number]) {
  const self = catalogHref(c, `/album-editions/${encodeURIComponent(key)}/discs/${disc.position}`)
  return {
    ...disc,
    links: {
      self,
      tracks: `${self}/tracks`,
      albumEdition: catalogHref(c, `/album-editions/${encodeURIComponent(key)}`),
    },
  }
}

function trackRepresentation(
  c: Context<ViewsEnv>,
  key: string,
  discNumber: number,
  track: MusicAlbumDetails['media'][number]['tracks'][number],
) {
  const disc = catalogHref(c, `/album-editions/${encodeURIComponent(key)}/discs/${discNumber}`)
  return {
    ...track,
    links: {
      self: `${disc}/tracks/${track.position}`,
      disc,
      ...(track.songKey ? { recording: catalogHref(c, `/recordings/${encodeURIComponent(track.songKey)}`) } : {}),
    },
  }
}

function musicProviderErrorResponse(c: Context<ViewsEnv>, error: unknown) {
  if (!(error instanceof MusicProviderError)) throw error
  const metadataFailure = metadataProblemResponse(c, error)
  if (metadataFailure) return metadataFailure
  return problem(
    c,
    error.status as 400 | 404 | 429 | 502,
    error.status === 404 ? 'not-found' : error.status === 400 ? 'validation-error' : 'upstream-unavailable',
    error.status === 404
      ? 'Music resource not found'
      : error.status === 400
        ? error.message
        : 'The music provider is unavailable',
  )
}
