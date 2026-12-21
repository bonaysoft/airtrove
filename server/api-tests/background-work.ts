import { env } from 'cloudflare:test'
import {
  clearFileTimers,
  fileAt,
  type GuardState,
  guardState,
  recordLeak,
  tagQueuedMessage,
} from './background-guard-state'

function wrapTimer(kind: 'timeout' | 'interval') {
  const state = guardState()
  const original = kind === 'timeout' ? state.originals.setTimeout : state.originals.setInterval
  return ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (!state.active || typeof handler !== 'function') {
      return original(handler as never, timeout as never, ...(args as never))
    }
    const generation = state.generation
    const id = state.nextTimerId++
    let handle: unknown
    const run = (...callArgs: unknown[]) => {
      state.timers.delete(id)
      state.handles.delete(handle)
      if (state.generation !== generation) {
        const message = `a ${kind} started by ${fileAt(generation)} ran during ${state.file ?? 'a later API test file'}`
        recordLeak(message)
        throw new Error(`API test background work leak: ${message}`)
      }
      return handler(...callArgs)
    }
    handle = original(run as never, timeout as never, ...(args as never))
    state.handles.set(handle, id)
    state.timers.set(id, {
      generation,
      handle,
      clear: () => {
        if (kind === 'timeout') state.originals.clearTimeout(handle as never)
        else state.originals.clearInterval(handle as never)
      },
    })
    return handle
  }) as typeof setTimeout
}

function wrapClear(kind: 'timeout' | 'interval') {
  const state = guardState()
  const original = kind === 'timeout' ? state.originals.clearTimeout : state.originals.clearInterval
  return ((handle?: unknown) => {
    const id = state.handles.get(handle)
    if (id !== undefined) {
      state.handles.delete(handle)
      state.timers.delete(id)
    }
    return original(handle as never)
  }) as typeof clearTimeout
}

interface QueueProducer {
  send?: (message: unknown, options?: { delaySeconds?: number }) => Promise<unknown>
  sendBatch?: (messages: Iterable<unknown>) => Promise<unknown>
}

function installGuardedQueue(state: GuardState): void {
  const current = (env as unknown as { JOBS?: QueueProducer }).JOBS
  if (!state.originalQueue && current && typeof current === 'object' && typeof current.send === 'function') {
    state.originalQueue = current
  }
  const original = state.originalQueue as QueueProducer | undefined
  const send = original?.send
  if (!send) throw new Error('The API test environment has no JOBS queue producer.')
  const guardedQueue = {
    async send(message: unknown, options?: { delaySeconds?: number }) {
      if (!state.active) recordLeak('a queue message was sent outside any API test file')
      const tagged = tagQueuedMessage(message, state.generation)
      state.outbox.push({ generation: state.generation, message })
      return send.call(original, tagged, options)
    },
    async sendBatch(messages: Iterable<{ body?: unknown; options?: { delaySeconds?: number } }>) {
      const items = [...messages]
      if (!state.active) recordLeak('a queue message was sent outside any API test file')
      for (const item of items) {
        state.outbox.push({ generation: state.generation, message: item.body ?? item })
      }
      const tagged = items.map((item) => ({
        ...item,
        body: tagQueuedMessage(item.body ?? item, state.generation),
      }))
      if (!original.sendBatch) {
        for (const item of tagged) await send.call(original, item.body, item.options)
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }
      }
      return original.sendBatch(tagged)
    },
  }
  Object.defineProperty(env, 'JOBS', {
    value: guardedQueue,
    configurable: true,
    writable: true,
    enumerable: true,
  })
}

export function installApiTestBackgroundGuard(): void {
  const state = guardState()
  installGuardedQueue(state)
  if (state.installed) return
  state.installed = true
  globalThis.setTimeout = wrapTimer('timeout') as typeof setTimeout
  globalThis.clearTimeout = wrapClear('timeout') as typeof clearTimeout
  globalThis.setInterval = wrapTimer('interval') as typeof setInterval
  globalThis.clearInterval = wrapClear('interval') as typeof clearInterval
}

export function beginApiTestFile(file: string | null): void {
  const state = guardState()
  installGuardedQueue(state)
  if (state.leaks.length > 0) {
    const leaks = state.leaks.splice(0)
    throw new Error(`Background work from an earlier API test file leaked:\n${leaks.join('\n')}`)
  }
  state.generation += 1
  state.active = true
  state.closing = false
  state.file = file
  state.files.set(state.generation, file)
}

export async function endApiTestFile(): Promise<void> {
  const state = guardState()
  if (!state.active) return
  const generation = state.generation
  state.closing = true
  clearFileTimers(state, generation)
  for (let round = 0; round < 10; round++) {
    const inflight = state.inflight.filter((entry) => entry.generation === generation)
    if (inflight.length === 0) break
    await Promise.allSettled(inflight.map((entry) => entry.promise))
    clearFileTimers(state, generation)
  }
  clearFileTimers(state, generation)
  state.outbox = state.outbox.filter((entry) => entry.generation !== generation)
  state.inflight = state.inflight.filter((entry) => entry.generation !== generation)
  state.tasks = state.tasks.filter((task) => task.generation !== generation)
  state.active = false
  state.closing = false
  state.file = null
}

export function trackBackgroundTask(label: string, work: Promise<unknown>): void {
  const state = guardState()
  const generation = state.generation
  const tracked = Promise.resolve(work).then(
    () => {
      if (state.generation !== generation) {
        recordLeak(`a waitUntil task (${label}) started by ${fileAt(generation)} finished during a later API test file`)
      }
    },
    () => {
      if (state.generation !== generation) {
        recordLeak(`a waitUntil task (${label}) started by ${fileAt(generation)} failed during a later API test file`)
      }
    },
  )
  state.tasks.push({ generation, label, promise: tracked })
}

export function guardedDefer(work: () => Promise<unknown>): void {
  let task: Promise<unknown>
  try {
    task = work()
  } catch (error) {
    task = Promise.reject(error)
  }
  trackBackgroundTask('defer', task)
}

export function guardedExecutionContext(): ExecutionContext {
  return {
    waitUntil(work: Promise<unknown>) {
      trackBackgroundTask('waitUntil', work)
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext
}

export function takeBackgroundWorkLeaks(): string[] {
  return guardState().leaks.splice(0)
}

export function queuedBackgroundMessages(): readonly unknown[] {
  return guardState().outbox.map((entry) => entry.message)
}

export async function simulateFileBoundary(nextFile = 'simulated-next-file'): Promise<void> {
  await endApiTestFile()
  beginApiTestFile(nextFile)
}
