import { zValidator } from '@hono/zod-validator'
import { requireMergePatch } from '@server/kernel/http'
import { backgroundTaskRunCreated } from '@server/modules/platform'
import { METADATA_SAMPLE_PROVIDERS } from '@shared/types/library'
import { METADATA_LANGUAGES, METADATA_REFRESH_INTERVALS } from '@shared/types/metadata'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  getMemberMetadataPreferences,
  getMetadataPreferences,
  readMetadataSample,
  requestMetadataRefresh,
  setMemberMetadataPreferences,
  updateMetadataPreferences,
} from '../usecases/metadata'
import type { LibraryEnv } from './env'

const preferencesPatch = z
  .object({
    language: z.enum(METADATA_LANGUAGES).nullable().optional(),
    localizedArtwork: z.boolean().optional(),
    refreshInterval: z.enum(METADATA_REFRESH_INTERVALS).optional(),
  })
  .refine((value) => Object.keys(value).length > 0)

const memberPreferences = z.object({ language: z.enum(METADATA_LANGUAGES).nullable() }).strict()

export function registerMemberMetadataRoutes(routes: Hono<LibraryEnv>) {
  routes.get('/account/metadata-preferences', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getMemberMetadataPreferences(c.get('deps'), c.get('principal').userId))
  })
  routes.put('/account/metadata-preferences', zValidator('json', memberPreferences), async (c) =>
    c.json(await setMemberMetadataPreferences(c.get('deps'), c.get('principal').userId, c.req.valid('json'))),
  )
}

export function registerMetadataRoutes(routes: Hono<LibraryEnv>) {
  routes.get(
    '/metadata-samples/:provider',
    zValidator('param', z.object({ provider: z.enum(METADATA_SAMPLE_PROVIDERS) })),
    zValidator('query', z.object({ language: z.string().trim().min(2).max(16).optional() })),
    async (c) => {
      c.header('Cache-Control', 'private, no-store')
      const { language } = c.req.valid('query')
      return c.json(await readMetadataSample(c.get('deps'), c.req.valid('param').provider, language))
    },
  )

  routes.get('/metadata-preferences', async (c) => c.json(await getMetadataPreferences(c.get('deps'))))

  routes.patch('/metadata-preferences', zValidator('json', preferencesPatch), async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    return c.json(await updateMetadataPreferences(c.get('deps'), c.req.valid('json')))
  })

  routes.post('/metadata-refreshes', async (c) => {
    return backgroundTaskRunCreated(c, 'refresh-library-metadata', await requestMetadataRefresh(c.get('deps')))
  })
}
