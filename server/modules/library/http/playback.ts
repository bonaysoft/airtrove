import { zValidator } from '@hono/zod-validator'
import { ResourceNotFoundError } from '@server/kernel/errors'
import { boundedCollection, problem } from '@server/kernel/http'
import { credentialsSecret } from '@server/modules/storage'
import { PLAYER_KINDS } from '@shared/types/library'
import type { Hono } from 'hono'
import { z } from 'zod'
import { listEmbeddedTracks } from '../usecases/embedded-tracks'
import {
  getPlayerPreferences,
  listFileSubtitles,
  readSubtitleAsWebVtt,
  setPlayerPreferences,
} from '../usecases/playback'
import type { LibraryEnv } from './env'
import { libraryFileId } from './schemas'

const fileParamsSchema = z.object({ fileId: libraryFileId })
const subtitleParamsSchema = z.object({ subtitleId: z.string().min(1).max(200) })
const preferencesSchema = z.object({ defaultPlayer: z.enum(PLAYER_KINDS) }).strict()

export function registerPlaybackRoutes(routes: Hono<LibraryEnv>) {
  routes.get('/media-files/:fileId/subtitles', async (c) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'File not found')
    let api = ''
    try {
      api = `${new URL(c.req.url).origin}/api`
    } catch {
      api = ''
    }
    try {
      const items = await listFileSubtitles(
        c.get('deps'),
        params.data.fileId,
        (subtitleId) => `${api}/subtitles/${encodeURIComponent(subtitleId)}/vtt`,
      )
      c.header('Cache-Control', 'private, no-store')
      return c.json(boundedCollection(items))
    } catch (error) {
      if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
      throw error
    }
  })

  routes.get('/media-files/:fileId/embedded-tracks', async (c) => {
    const params = fileParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 404, 'not-found', 'File not found')
    try {
      const items = await listEmbeddedTracks(c.get('deps'), credentialsSecret(c), params.data.fileId)
      c.header('Cache-Control', 'private, no-store')
      return c.json(boundedCollection(items))
    } catch (error) {
      if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
      throw error
    }
  })

  routes.get('/subtitles/:subtitleId/vtt', zValidator('param', subtitleParamsSchema), async (c) => {
    try {
      const vtt = await readSubtitleAsWebVtt(c.get('deps'), credentialsSecret(c), c.req.valid('param').subtitleId)
      return c.body(vtt, 200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=3600' })
    } catch (error) {
      if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
      throw error
    }
  })

  routes.get('/account/player-preferences', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getPlayerPreferences(c.get('deps'), c.get('principal').userId))
  })
  routes.put('/account/player-preferences', zValidator('json', preferencesSchema), async (c) =>
    c.json(await setPlayerPreferences(c.get('deps'), c.get('principal').userId, c.req.valid('json'))),
  )
}
