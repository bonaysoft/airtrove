import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { frequentIdleSteps } from '@server/composition'
import { createDb } from '@server/db/client'
import type { JobHandlers, JobMessage } from '@server/modules/platform'
import { createMemoryJobQueue } from '@server/modules/platform/testing'
import {
  backgroundTaskHandler,
  listBackgroundTasks,
  type MetadataCooldownGate,
  runCronTasks,
} from '@server/modules/platform/usecases/background-tasks'
import { createJobsRepo } from '@server/modules/platform/wiring'
import worker from '@server/worker'
import { backgroundTaskCollectionSchema, backgroundTaskRunSchema } from '@shared/background-tasks'
import { expect, it, vi } from 'vitest'
import { fileVideo } from './library-fixtures'
import { sessionCookie, sessionInsert } from './sessions'

async function signIn(role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
    ).bind(userId, role, role, now, now),
    sessionInsert(env.DB, userId, token),
  ])
  return sessionCookie(token)
}

it('authorizes, deduplicates, and records manual task runs', async () => {
  const send = vi
    .fn<(message: JobMessage) => Promise<QueueSendResponse>>()
    .mockResolvedValue({ metadata: { metrics: { backlogCount: 1, backlogBytes: 1 } } })
  const testEnv = { ...env, JOBS: { ...env.JOBS, send } }
  const path = '/api/background-tasks'
  const taskId = 'check-service-health'
  const runPath = `${path}/${taskId}/runs`
  const [admin, member] = await Promise.all([signIn('admin'), signIn('user')])
  const api = (path: string, cookie: string, method = 'GET') =>
    app.fetch(new Request(`https://app.test${path}`, { method, headers: { cookie } }), testEnv)
  const readTasks = async () => {
    const response = await api(path, admin)
    expect(response.status).toBe(200)
    return backgroundTaskCollectionSchema.parse(await response.json()).items
  }
  const readTask = async () => (await readTasks()).find((item) => item.id === taskId)

  expect((await api(path, member)).status).toBe(403)
  expect((await api(runPath, member, 'POST')).status).toBe(403)
  expect((await api(`${path}/unknown/runs`, admin, 'POST')).status).toBe(404)
  const tasks = await readTasks()
  expect(tasks).toHaveLength(11)
  expect(tasks.find(({ id }) => id === 'check-subscriptions')).toMatchObject({
    canRunManually: true,
    area: 'discovery',
    schedules: [{ intervalMinutes: 30 }, { intervalMinutes: 360 }],
  })
  expect(tasks.some(({ id }) => id === 'sync-external-libraries')).toBe(false)
  expect(tasks.find(({ id }) => id === 'clean-expired-data')).toMatchObject({ canRunManually: false, area: 'system' })
  expect(tasks.some(({ id }) => id === 'purge-removed-members')).toBe(false)
  expect((await api(`${path}/purge-removed-members/runs`, admin, 'POST')).status).toBe(404)
  const automatic = await api(`${path}/clean-expired-data/runs`, admin, 'POST')
  expect(automatic.status).toBe(409)
  expect(await automatic.json()).toMatchObject({ type: 'https://app.test/problems/background-task-automatic' })
  expect(tasks.find(({ id }) => id === taskId)).toMatchObject({ canRunManually: true, run: null })

  const attempts = await Promise.all([api(runPath, admin, 'POST'), api(runPath, admin, 'POST')])
  expect(attempts.map((response) => response.status).sort()).toEqual([201, 409])
  expect(send).toHaveBeenCalledTimes(1)
  const accepted = attempts.find((response) => response.status === 201)
  const run = backgroundTaskRunSchema.parse(await accepted?.json())
  expect((await readTask())?.run).toMatchObject({ id: run.id, status: 'queued' })
  const ack = vi.fn()
  const message = send.mock.calls[0][0]
  const batch = { messages: [{ body: message, ack }] } as unknown as Parameters<typeof worker.queue>[0]
  await worker.queue(batch, testEnv)
  await worker.queue(batch, testEnv)
  expect(ack).toHaveBeenCalledTimes(2)
  const completed = await readTask()
  expect(completed?.run).toMatchObject({ id: run.id, status: 'succeeded', trigger: 'manual', failure: null })
  expect(completed?.runs).toEqual([completed?.run])
  const runLocation = new URL(accepted?.headers.get('Location') as string).pathname
  expect(runLocation).toBe(`${runPath}/${run.id}`)
  const readRun = await api(runLocation, admin)
  expect(readRun.status).toBe(200)
  expect(backgroundTaskRunSchema.parse(await readRun.json())).toEqual(completed?.run)
  expect((await api(runLocation, member)).status).toBe(403)
  expect((await api(`${path}/search-subtitles/runs/${run.id}`, admin)).status).toBe(404)
  expect(completed?.schedules.map(({ intervalMinutes }) => intervalMinutes)).toEqual([30])

  expect((await api(runPath, admin, 'POST')).status).toBe(201)
  expect((await readTask())?.runs.map(({ status }) => status)).toEqual(['queued', 'succeeded'])
})

it('reports a dispatch failure and allows another attempt', async () => {
  const admin = await signIn('admin')
  const path = 'https://app.test/api/background-tasks'
  const send = vi.fn().mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValue(undefined)
  const testEnv = { ...env, JOBS: { ...env.JOBS, send } }
  const run = () =>
    app.fetch(
      new Request(`${path}/search-subtitles/runs`, {
        method: 'POST',
        headers: { cookie: admin },
      }),
      testEnv,
    )
  expect((await run()).status).toBe(503)
  const response = await app.fetch(new Request(path, { headers: { cookie: admin } }), testEnv)
  expect(
    backgroundTaskCollectionSchema.parse(await response.json()).items.find(({ id }) => id === 'search-subtitles')?.run,
  ).toMatchObject({ status: 'failed', failure: 'dispatch' })
  expect((await run()).status).toBe(201)
})

it('reports the deferred run and resumes maintenance on a frequent pass', async () => {
  const deps = { jobsRepo: createJobsRepo(createDb(env)), jobQueue: createMemoryJobQueue() }
  const admin = await signIn('admin')
  const execute = vi.fn()
  const busy: MetadataCooldownGate = { until: async () => Date.now() + 60_000, note: async () => false }
  const idle: MetadataCooldownGate = { ...busy, until: async () => null }
  const handlers = (cooldown: MetadataCooldownGate) =>
    ({ background_task: backgroundTaskHandler(execute, cooldown) }) as unknown as JobHandlers

  await runCronTasks(deps, handlers(busy), 'maintenance')
  expect(execute).not.toHaveBeenCalledWith('refresh-library-metadata', 'maintenance', expect.anything())
  const response = await app.fetch(
    new Request('https://app.test/api/background-tasks', {
      headers: { cookie: admin },
    }),
    env,
  )
  expect(response.status).toBe(200)
  const { items } = backgroundTaskCollectionSchema.parse(await response.json())
  expect(items.find(({ id }) => id === 'refresh-library-metadata')?.run).toMatchObject({
    status: 'deferred',
    trigger: 'scheduled',
    failure: null,
  })

  execute.mockClear()
  await runCronTasks(deps, handlers(idle), 'frequent', () => Date.now() + 61_000)
  expect(execute).toHaveBeenCalledWith('refresh-library-metadata', 'maintenance', expect.anything())
  expect(execute).not.toHaveBeenCalledWith('refresh-zpan-sessions', 'maintenance', expect.anything())
  const task = (await listBackgroundTasks(deps)).find(({ id }) => id === 'refresh-library-metadata')
  expect(task?.runs.find(({ trigger }) => trigger === 'scheduled')).toMatchObject({
    status: 'succeeded',
    failure: null,
  })
})

it('checks every due follow and list when an administrator runs the subscription check', async () => {
  const send = vi
    .fn<(message: JobMessage) => Promise<QueueSendResponse>>()
    .mockResolvedValue({ metadata: { metrics: { backlogCount: 1, backlogBytes: 1 } } })
  const testEnv = { ...env, JOBS: { ...env.JOBS, send } }
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const admin = await signIn('admin')
  const userId = crypto.randomUUID()
  const now = Date.now()
  const follow = crypto.randomUUID()
  const list = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, 'member', 'user', 0, ?, ?)`,
    ).bind(userId, now, now),
    env.DB.prepare(
      `INSERT INTO subscriptions (id, user_id, source, source_key, action, next_check_at, created_at, updated_at)
       VALUES (?, ?, 'artist', 'airmeta:artist:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711', 'notify', ?, ?, ?)`,
    ).bind(follow, userId, now - 60_000, now, now),
    env.DB.prepare(
      `INSERT INTO subscriptions (id, user_id, source, source_key, action, title, frequency, next_check_at, created_at, updated_at)
       VALUES (?, ?, 'list', 'douban:doulist:1', 'mark', 'Films', 'daily', ?, ?, ?)`,
    ).bind(list, userId, now - 60_000, now, now),
  ])

  const accepted = await app.fetch(
    new Request('https://app.test/api/background-tasks/check-subscriptions/runs', {
      method: 'POST',
      headers: { cookie: admin },
    }),
    testEnv,
  )
  expect(accepted.status).toBe(201)
  const [run] = send.mock.calls[0]
  const batch = { messages: [{ body: run, ack: vi.fn() }] } as unknown as Parameters<typeof worker.queue>[0]
  await worker.queue(batch, testEnv)

  const checked = await env.DB.prepare('SELECT checked_at, last_error FROM subscriptions WHERE id = ?')
    .bind(follow)
    .first<{ checked_at: number | null; last_error: string | null }>()
  expect(checked?.last_error).toBeTruthy()
  const listCheck = await env.DB.prepare("SELECT status FROM jobs WHERE kind = 'subscription_check' AND dedupe_key = ?")
    .bind(list)
    .first<{ status: string }>()
  expect(listCheck).not.toBeNull()
  vi.restoreAllMocks()
})

it('records only health on idle D1 and picks up a due list and a stranded event on the next tick', async () => {
  const send = vi.fn().mockResolvedValue(undefined)
  const testEnv = { ...env, JOBS: { ...env.JOBS, send } }
  const jobsRepo = createJobsRepo(createDb(env))
  async function tick() {
    const waits: Promise<unknown>[] = []
    await worker.scheduled({ cron: '*/30 * * * *' } as ScheduledController, testEnv, {
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
    } as unknown as ExecutionContext)
    await Promise.all(waits)
    return (await listBackgroundTasks({ jobsRepo })).filter((task) => task.run).map((task) => task.id)
  }
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id,name,role,disabled,created_at,updated_at) VALUES ('owner','owner','admin',0,?,?)",
    ).bind(now, now),
    env.DB.prepare(`INSERT INTO subscriptions (id,user_id,source,source_key,action,title,frequency,next_check_at,created_at,updated_at)
       VALUES ('list','owner','list','douban:doulist:1','mark','Films','daily',?,?,?)`).bind(now + 3600000, now, now),
    env.DB.prepare(`INSERT INTO jobs (id,kind,payload,status,run_after,created_at,updated_at)
      VALUES ('event','event_delivery','{}','queued',?,?,?)`).bind(now, now, now),
  ])
  expect(await tick()).toEqual(['check-service-health'])
  await env.DB.batch([
    env.DB.prepare('UPDATE subscriptions SET next_check_at = ?').bind(now),
    env.DB.prepare("UPDATE jobs SET run_after = ? WHERE id = 'event'").bind(now - 600000),
  ])
  expect(await tick()).toEqual(['check-service-health', 'check-subscriptions', 'deliver-notifications'])
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'event' }), undefined)
  expect(await jobsRepo.listUnfinished('subscription_check', 1)).toHaveLength(1)
})

it('detects withdrawal cleanup, paused and auto-routed downloads, and stranded notification deliveries on D1', async () => {
  const idle = frequentIdleSteps(env, 30)
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id,name,role,disabled,created_at,updated_at) VALUES ('member','member','user',0,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO requests (id,requested_by_user_id,work_key,media_key,status,next_search_at,created_at,updated_at) VALUES ('request','member','Movie:tmdb:1','tmdb:movie:1','approved',2,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO downloaders (id,kind,endpoint,credentials_encrypted,created_at,updated_at) VALUES ('host','hosted','','sealed',1,1)",
    ),
    env.DB.prepare(`INSERT INTO downloads (id,user_id,idempotency_key,request_hash,resource_ref,resource_key,downloader_id,spec_json,status,request_id,for_user_id,is_auto_routed,created_at,updated_at)
 VALUES ('download','member','key','hash','ref','tmdb:movie:1','host','{}','queued','request','member',1,1,1)`),
    env.DB.prepare(
      "INSERT INTO notification_channels (id,kind,label,config,secret_hints,language,created_at,updated_at) VALUES ('channel','email','mail','{}','{}','en',1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO notification_channel_deliveries (id,channel_id,event,payload,status,deliver_after,created_at,updated_at) VALUES ('delivery','channel','request-approved','{}','pending',1,1,1)",
    ),
  ])
  const first = await idle(2)
  expect(first.has('fulfil-requests')).toBe(false)
  expect(first.has('reroute-downloads')).toBe(false)
  expect(first.has('deliver-notifications')).toBe(true)
  await env.DB.batch([
    env.DB.prepare('UPDATE requests SET deleted_at=3,next_search_at=NULL'),
    env.DB.prepare("UPDATE downloads SET status='paused',suspension_created_at=3"),
  ])
  const later = await idle(1800004)
  expect(later.has('fulfil-requests')).toBe(false)
  expect(later.has('cancel-paused-downloads')).toBe(false)
  expect(later.has('reroute-downloads')).toBe(true)
  expect(later.has('deliver-notifications')).toBe(false)
})

it('detects unlinked subtitles without a provider and artwork for a held album on D1', async () => {
  const idle = frequentIdleSteps(env, 30)
  const file = await fileVideo({ storageId: 'storage', tmdbId: 1, mediaType: 'movie', fileName: 'film.mkv' })
  expect((await idle(Date.now())).has('search-subtitles')).toBe(true)
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO fetched_subtitles (id,file_id,language,origin,format,content,created_at,updated_at) VALUES ('subtitle',?,'en','machine','srt','text',1,1)",
    ).bind(file.id),
    env.DB.prepare(
      "INSERT INTO jf_media_items (id,type,title,sort_title,details,added_at,created_at,updated_at) VALUES ('album','MusicAlbum','Album','album','{}',1,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO jf_media_item_external_ids (id,item_id,provider,external_id,created_at,updated_at) VALUES ('id','album','airmeta-album','00000000-0000-7000-8000-000000000001',1,1)",
    ),
  ])
  const result = await idle(Date.now())
  expect(result.has('search-subtitles')).toBe(false)
  expect(result.has('backfill-music-artwork')).toBe(false)
  expect(result.has('rebuild-collections')).toBe(false)
})

it('only schedules a video search with a usable subtitle provider on D1', async () => {
  const idle = frequentIdleSteps(env, 30)
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO storages (id,name,kind,endpoint,bucket,credentials_encrypted,created_at,updated_at) VALUES ('drive','Drive','s3','https://s3.test','media','encrypted',1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO metadata_sources (id,provider,role,credentials_encrypted,options,is_enabled,health_status,health_retry_at,created_at,updated_at) VALUES ('provider','assrt','subtitles','sealed','{}',1,'quota',100,1,1)",
    ),
  ])
  await fileVideo({ storageId: 'drive', tmdbId: 1, mediaType: 'movie', fileName: 'film.mkv' })
  expect((await idle(99)).has('search-subtitles')).toBe(true)
  expect((await idle(100)).has('search-subtitles')).toBe(false)
})
