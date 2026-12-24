import { zValidator } from '@hono/zod-validator'
import { boundedCollection, pageRepresentation, requireMergePatch } from '@server/kernel/http'
import { backgroundTaskRunCreated } from '@server/modules/platform'
import { SUBTITLE_RETRY_DAYS, SUBTITLE_RETRY_INTERVALS } from '@shared/types/library'
import { SUBTITLE_SOURCE_IDS } from '@shared/types/metadata'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  getSubtitleCoverage,
  getSubtitlePreferences,
  listMissingSubtitles,
  listSubtitleSources,
  searchMissingSubtitlesAgain,
  updateSubtitlePreferences,
  updateSubtitleSource,
} from '../usecases/subtitles'
import type { LibraryEnv } from './env'

const chinese = z.enum(['zh-Hans', 'zh-Hant'])
const nonEmpty = <T extends z.ZodRawShape>(shape: T) =>
  z
    .object(shape)
    .strict()
    .refine((value) => Object.keys(value).length > 0)

const preferencesPatch = nonEmpty({
  primaryLanguage: chinese.optional(),
  fallbackLanguage: chinese.nullable().optional(),
  extraLanguage: z.literal('en').nullable().optional(),
  preferBilingual: z.boolean().optional(),
  embeddedCounts: z.boolean().optional(),
  retryInterval: z.enum(SUBTITLE_RETRY_INTERVALS).optional(),
  retryDays: z
    .number()
    .int()
    .refine((value) => (SUBTITLE_RETRY_DAYS as readonly number[]).includes(value))
    .optional(),
  autoSync: z.boolean().optional(),
  translation: z
    .object({
      enabled: z.boolean().optional(),
      baseUrl: z
        .string()
        .trim()
        .max(500)
        .refine((value) => value === '' || /^https?:\/\/[^\s]+$/i.test(value), 'An http(s) address')
        .nullable()
        .optional(),
      model: z.string().trim().max(120).optional(),
      apiKey: z.string().max(500).optional(),
    })
    .strict()
    .optional(),
})

const sourcePatch = nonEmpty({
  enabled: z.boolean().optional(),
  apiKey: z.string().max(500).optional(),
  username: z.string().max(200).optional(),
  password: z.string().max(500).optional(),
})

const pageQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()

export function registerSubtitleRoutes(routes: Hono<LibraryEnv>) {
  routes.get('/subtitle-preferences', async (c) => c.json(await getSubtitlePreferences(c.get('deps'))))

  routes.patch('/subtitle-preferences', zValidator('json', preferencesPatch), async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    const patch = c.req.valid('json') as Parameters<typeof updateSubtitlePreferences>[1]
    return c.json(await updateSubtitlePreferences(c.get('deps'), patch))
  })

  routes.get('/subtitle-sources', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(boundedCollection(await listSubtitleSources(c.get('deps'))))
  })

  routes.patch(
    '/subtitle-sources/:id',
    zValidator('param', z.object({ id: z.enum(SUBTITLE_SOURCE_IDS) })),
    zValidator('json', sourcePatch),
    async (c) => {
      const unsupported = requireMergePatch(c)
      if (unsupported) return unsupported
      return c.json(await updateSubtitleSource(c.get('deps'), c.req.valid('param').id, c.req.valid('json')))
    },
  )

  routes.get('/subtitle-coverage', async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getSubtitleCoverage(c.get('deps')))
  })

  routes.get('/missing-subtitles', zValidator('query', pageQuery), async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const page = c.req.valid('query')
    const result = await listMissingSubtitles(c.get('deps'), page)
    return c.json(pageRepresentation(result.items, page.page, page.pageSize, result.total))
  })

  routes.post('/subtitle-searches', async (c) => {
    return backgroundTaskRunCreated(c, 'search-subtitles', await searchMissingSubtitlesAgain(c.get('deps')))
  })
}
