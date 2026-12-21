export const GENERATION_FIELD = '__airtroveApiTestFileGeneration'

export interface TimerEntry {
  generation: number
  handle: unknown
  clear: () => void
}

export interface TrackedTask {
  generation: number
  label: string
  promise: Promise<unknown>
}

export interface GuardState {
  installed: boolean
  generation: number
  active: boolean
  closing: boolean
  file: string | null
  files: Map<number, string | null>
  timers: Map<number, TimerEntry>
  handles: Map<unknown, number>
  nextTimerId: number
  outbox: Array<{ generation: number; message: unknown }>
  inflight: Array<{ generation: number; promise: Promise<void> }>
  tasks: TrackedTask[]
  leaks: string[]
  originals: {
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
    setInterval: typeof setInterval
    clearInterval: typeof clearInterval
  }
  originalQueue: unknown
}

const STATE_KEY = Symbol.for('airtrove.api-tests.background-work')
const host = globalThis as unknown as Record<symbol, GuardState | undefined>

export function guardState(): GuardState {
  const existing = host[STATE_KEY]
  if (existing) return existing
  const created: GuardState = {
    installed: false,
    generation: 0,
    active: false,
    closing: false,
    file: null,
    files: new Map(),
    timers: new Map(),
    handles: new Map(),
    nextTimerId: 0,
    outbox: [],
    inflight: [],
    tasks: [],
    leaks: [],
    originals: {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
    },
    originalQueue: undefined,
  }
  host[STATE_KEY] = created
  return created
}

export function fileAt(generation: number): string {
  return guardState().files.get(generation) ?? `generation ${generation}`
}

export function recordLeak(message: string): void {
  guardState().leaks.push(message)
}

export function tagQueuedMessage(message: unknown, generation: number): unknown {
  if (typeof message !== 'object' || message === null) return message
  return { ...(message as Record<string, unknown>), [GENERATION_FIELD]: generation }
}

export function claimQueuedMessage(body: unknown): number | null {
  const state = guardState()
  if (!state.active || state.closing) return null
  if (typeof body !== 'object' || body === null) return null
  const generation = (body as Record<string, unknown>)[GENERATION_FIELD]
  return generation === state.generation ? state.generation : null
}

export function trackQueueDelivery(generation: number, promise: Promise<void>): void {
  const state = guardState()
  const entry = { generation, promise }
  state.inflight.push(entry)
  void promise.finally(() => {
    state.inflight = state.inflight.filter((candidate) => candidate !== entry)
  })
}

export function clearFileTimers(state: GuardState, generation: number): void {
  for (const [id, entry] of [...state.timers]) {
    if (entry.generation !== generation) continue
    entry.clear()
    state.timers.delete(id)
    state.handles.delete(entry.handle)
  }
}
