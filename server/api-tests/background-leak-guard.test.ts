import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { afterEach, expect, it, vi } from 'vitest'
import {
  guardedDefer,
  guardedExecutionContext,
  queuedBackgroundMessages,
  simulateFileBoundary,
  takeBackgroundWorkLeaks,
} from './background-work'
import { insertRequest, requestedItemId } from './request-rows'

afterEach(() => vi.unstubAllGlobals())

it('keeps request fulfilment enqueued by a file from running after its boundary against the next file’s fakes [guard: api-background-work]', async () => {
  const userId = crypto.randomUUID()
  const now = Date.now()
  await env.DB.prepare('INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, 'Guard', 'admin', now, now)
    .run()
  const itemId = await requestedItemId('tmdb:movie:9003', 'Film 9003')
  const requestId = crypto.randomUUID()
  await insertRequest({ id: requestId, userId, itemId, status: 'approved', nextSearchAt: now - 1, at: now - 1 }).run()

  const firstFileFetch = vi.fn(async () => new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', firstFileFetch)
  await createDeps(env).requestFulfilmentQueue?.enqueue({ requestId })
  expect(queuedBackgroundMessages()).toEqual([expect.objectContaining({ type: 'request_fulfilment', requestId })])

  await simulateFileBoundary('guard-second-file')
  const nextFileFetch = vi.fn(async () => new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', nextFileFetch)
  await new Promise((resolve) => setTimeout(resolve, 120))

  const row = await env.DB.prepare('SELECT fulfilment, next_search_at FROM requests WHERE id = ?')
    .bind(requestId)
    .first<{ fulfilment: string | null; next_search_at: number | null }>()
  expect(row).toEqual({ fulfilment: null, next_search_at: now - 1 })
  expect(firstFileFetch).not.toHaveBeenCalled()
  expect(nextFileFetch).not.toHaveBeenCalled()
  expect(takeBackgroundWorkLeaks()).toEqual([])
})

it('clears timers, waitUntil tasks and deferred work at a file boundary before the next file’s fakes [guard: api-background-work]', async () => {
  let timerFired = false
  let waitUntilFired = false
  setTimeout(() => {
    timerFired = true
  }, 20)
  guardedExecutionContext().waitUntil(
    new Promise<void>((resolve) => {
      setTimeout(() => {
        waitUntilFired = true
        resolve()
      }, 20)
    }),
  )
  guardedDefer(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await fetch('https://leaked-from-first-file.test/')
  })

  await simulateFileBoundary('guard-second-file')
  const nextFileFetch = vi.fn(async () => new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', nextFileFetch)
  await new Promise((resolve) => setTimeout(resolve, 60))

  expect(timerFired).toBe(false)
  expect(waitUntilFired).toBe(false)
  expect(nextFileFetch).not.toHaveBeenCalled()
  expect(takeBackgroundWorkLeaks()).toEqual([])
})

it('records a waitUntil task that finishes after the file boundary as a leak [guard: api-background-work]', async () => {
  let finish!: () => void
  guardedExecutionContext().waitUntil(
    new Promise<void>((resolve) => {
      finish = resolve
    }),
  )

  await simulateFileBoundary('guard-after-late-wait-until')
  finish()
  await Promise.resolve()

  expect(takeBackgroundWorkLeaks()).toEqual([expect.stringContaining('waitUntil task')])
})
