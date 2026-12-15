import { zValidator } from '@hono/zod-validator'
import { pageQuery, pageResponse, pageSlice, problem } from '@server/kernel/http'
import { archivedFileError, credentialsSecret, respondWithArchivedFile } from '@server/modules/storage'
import { parseMusicBrainzMediaKey } from '@shared/media-key'
import {
  MUSIC_LIBRARY_ALBUM_ORDER_BY,
  MUSIC_LIBRARY_ALBUM_ORDERS,
  MUSIC_LIBRARY_ALBUM_SORTS,
  type MusicLibraryAlbumOrderBy,
  type MusicLibraryAlbumSort,
} from '@shared/types/library'
import type { Hono } from 'hono'
import { z } from 'zod'
import { readTrackLyrics } from '../usecases/lyrics'
import {
  getLibraryAlbum,
  listLibraryArtists,
  type MusicLibraryLinks,
  openLibraryTrack,
  pageLibraryAlbums,
  pageLibraryTracks,
} from '../usecases/music-files'
import type { LibraryEnv } from './env'
import { libraryFileId } from './schemas'

const albumKeyParamsSchema = z.object({
  mediaKey: z
    .string()
    .trim()
    .refine(
      (value) => parseMusicBrainzMediaKey(value)?.resourceType === 'release-group',
      'An album identifier is required',
    ),
})
const trackParamsSchema = z.object({ trackId: libraryFileId })
const genre = z.string().trim().min(1).max(100).optional()
const albumsQuerySchema = pageQuery({ pageSize: 50, maxPageSize: 100 })
  .extend({ genre, orderBy: z.enum(MUSIC_LIBRARY_ALBUM_ORDERS).default(MUSIC_LIBRARY_ALBUM_ORDER_BY.added) })
  .strict()
const artistsQuerySchema = pageQuery({ pageSize: 50, maxPageSize: 100 }).strict()
const tracksQuerySchema = pageQuery({ pageSize: 100, maxPageSize: 100 })
  .extend({
    genre,
    recordingKeys: z
      .string()
      .transform((value) => value.split(',').filter(Boolean))
      .pipe(z.array(z.string().max(80)).min(1).max(100))
      .optional(),
  })
  .strict()
const ALBUM_SORT_BY_ORDER = Object.fromEntries(
  MUSIC_LIBRARY_ALBUM_SORTS.map((sort) => [MUSIC_LIBRARY_ALBUM_ORDER_BY[sort], sort]),
) as Record<MusicLibraryAlbumOrderBy, MusicLibraryAlbumSort>

export function musicLibraryLinks(c: { req: { url: string } }): MusicLibraryLinks {
  const api = `${new URL(c.req.url).origin}/api`
  return { trackStream: (trackId) => `${api}/music-library/tracks/${trackId}/stream` }
}

export function registerMusicLibraryRoutes(routes: Hono<LibraryEnv>) {
  routes.get('/music-library/albums', zValidator('query', albumsQuerySchema), async (c) => {
    const { genre, orderBy, ...page } = c.req.valid('query')
    const result = await pageLibraryAlbums(c.get('deps'), { genre, sort: ALBUM_SORT_BY_ORDER[orderBy], page })
    return pageResponse(c, page, result.items, result.total, { genres: result.genres })
  })
  routes.get('/music-library/artists', zValidator('query', artistsQuerySchema), async (c) => {
    const page = c.req.valid('query')
    const artists = await listLibraryArtists(c.get('deps'))
    return pageResponse(c, page, pageSlice(artists, page), artists.length)
  })
  routes.get('/music-library/tracks', zValidator('query', tracksQuerySchema), async (c) => {
    const { genre, recordingKeys, ...page } = c.req.valid('query')
    const result = await pageLibraryTracks(c.get('deps'), musicLibraryLinks(c), { genre, recordingKeys, page })
    return pageResponse(c, page, result.items, result.total)
  })
  routes.get('/music-library/albums/:mediaKey', zValidator('param', albumKeyParamsSchema), async (c) => {
    const album = await getLibraryAlbum(c.get('deps'), c.req.valid('param').mediaKey, musicLibraryLinks(c))
    return album ? c.json(album) : problem(c, 404, 'not-found', 'The library holds none of this album')
  })
  routes.get('/music-library/tracks/:trackId/lyrics', async (c) => {
    const params = trackParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'Track not found')
    const lyrics = await readTrackLyrics(c.get('deps'), credentialsSecret(c), params.data.trackId)
    c.header('Cache-Control', 'private, max-age=3600')
    return c.json(lyrics)
  })
  routes.on(['GET', 'HEAD'], '/music-library/tracks/:trackId/stream', async (c) => {
    const params = trackParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'Track not found')
    try {
      const stream = await openLibraryTrack(c.get('deps'), credentialsSecret(c), {
        trackId: params.data.trackId,
        range: c.req.header('Range'),
        method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
      })
      return respondWithArchivedFile(c, stream)
    } catch (error) {
      return archivedFileError(c, error)
    }
  })
}
