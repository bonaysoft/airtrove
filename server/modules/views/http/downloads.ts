import { problem, setPageLinks } from '@server/kernel/http'
import { downloadRepresentation, listDownloads } from '@server/modules/acquisition'
import { DOWNLOAD_STATUSES } from '@shared/downloads'
import type { Hono } from 'hono'
import { z } from 'zod'
import { worksOfDownloads } from '../usecases/download-works'
import type { ViewsEnv } from './env'

const listSchema = z.object({
  status: z.enum(DOWNLOAD_STATUSES).optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  include: z.literal('work').optional(),
})

export function registerDownloadListRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/downloads', async (c) => {
    const parsed = listSchema.safeParse(c.req.query())
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')
    const { include, ...pagination } = parsed.data
    const deps = c.get('deps')
    const result = await listDownloads(deps, c.get('principal').userId, pagination)
    const works = include === 'work' ? await worksOfDownloads(deps, result.items) : new Map()
    setPageLinks(c, parsed.data, result.total)
    return c.json({
      items: await Promise.all(
        result.items.map(async (item) => {
          const work = works.get(item.id)
          return { ...(await downloadRepresentation(c, item)), ...(work && { work }) }
        }),
      ),
      pagination: {
        ...pagination,
        totalItems: result.total,
        totalPages: Math.ceil(result.total / parsed.data.pageSize),
      },
    })
  })
}
