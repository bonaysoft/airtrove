import { zValidator } from '@hono/zod-validator'
import { problem, requireAdminMiddleware, setPageLinks } from '@server/kernel/http'
import { getNodeTask, listNodeTasks, publicDownloadError, type TaskViews } from '@server/modules/acquisition'
import { releaseGrade } from '@server/modules/requests'
import { DOWNLOAD_TASK_GROUPS } from '@shared/download-task-groups'
import type { AdminDownloadTask } from '@shared/types/acquisition'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { Deps } from '../usecases/deps'
import { downloadWorks } from '../usecases/download-works'
import type { ViewsEnv } from './env'

const listQuerySchema = z.object({
  group: z.enum(DOWNLOAD_TASK_GROUPS).optional(),
  downloaderId: z.string().uuid().optional(),
  requesterId: z.string().trim().min(1).max(200).optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
})

const paramsSchema = z.object({ downloadId: z.string().trim().min(1) })

export function registerNodeTaskRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/node-tasks', requireAdminMiddleware, zValidator('query', listQuerySchema), async (c) => {
    const deps = c.get('deps')
    const query = c.req.valid('query')
    const page = await listNodeTasks(deps, taskViews(deps), query)
    const filter = Object.entries({
      group: query.group,
      downloaderId: query.downloaderId,
      requesterId: query.requesterId,
    })
    setPageLinks(
      c,
      query,
      page.pagination.totalItems,
      Object.fromEntries(filter.filter(([, value]) => value !== undefined)) as Record<string, string>,
    )
    return c.json({ ...page, items: page.items.map(redacted) })
  })

  routes.get('/node-tasks/:downloadId', requireAdminMiddleware, zValidator('param', paramsSchema), async (c) => {
    const deps = c.get('deps')
    const task = await getNodeTask(deps, taskViews(deps), c.req.valid('param').downloadId)
    if (!task) return problem(c, 404, 'not-found', 'Download not found')
    return c.json(redacted(task))
  })
}

function taskViews(deps: Deps): TaskViews {
  return {
    listByDownloads: (downloadIds) => deps.requestsRepo.listByDownloads(downloadIds),
    releaseGrade,
    worksOf: (downloads) => downloadWorks(deps, downloads),
  }
}

function redacted<T extends AdminDownloadTask>(task: T): T {
  return { ...task, error: task.error ? publicDownloadError(task.error) : null }
}
