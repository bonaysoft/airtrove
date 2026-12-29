import type { LiveDownloadProgress, LiveEvent } from '@shared/types/platform'
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query'
import { getSession, sessionQueryKey } from '@/shared/lib/identity'
import { queryKeys } from '@/shared/lib/query-keys'

let connected = false
const listeners = new Set<() => void>()

export function isLiveConnected() {
  return connected
}

export function subscribeLive(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function setConnected(next: boolean) {
  if (connected === next) return
  connected = next
  for (const listener of listeners) listener()
}

export function pollUnlessLive(interval: number | false) {
  return () => (connected ? false : interval)
}

const PROGRESS_FIELDS = [
  'stage',
  'downloadedBytes',
  'storageUploadedBytes',
  'checkedBytes',
  'totalBytes',
  'downloadBps',
  'storageUploadBps',
  'connections',
  'seeders',
] as const satisfies ReadonlyArray<keyof LiveDownloadProgress>

type Progress = { id: string } & LiveDownloadProgress
type Json = Record<string, unknown>
type JsonValue = Json | JsonValue[] | string | number | boolean | null

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null

function parseLiveEvent(data: string): LiveEvent | null {
  try {
    return JSON.parse(data) as LiveEvent
  } catch {
    return null
  }
}

function applyProgress(target: Json, event: Progress): Json {
  const next: Json = { ...target }
  for (const field of PROGRESS_FIELDS) if (field in target) next[field] = event[field]
  if (isObject(target.progress)) {
    const nested: Json = { ...target.progress }
    for (const field of PROGRESS_FIELDS) if (field in target.progress) nested[field] = event[field]
    next.progress = nested
  } else if ('progress' in target && 'downloadedBytes' in target) {
    next.progress =
      event.totalBytes && event.totalBytes > 0 ? Math.min(1, event.downloadedBytes / event.totalBytes) : null
  }
  return next
}

const carriesProgress = (value: Json) =>
  'downloadedBytes' in value || (isObject(value.progress) && 'downloadedBytes' in value.progress)

export function patchDownloadProgress<T>(data: T, event: Progress): T {
  const walk = (value: unknown): JsonValue => {
    if (Array.isArray(value)) {
      let changed = false
      const next = value.map((item) => {
        const patched = walk(item)
        if (patched !== item) changed = true
        return patched
      })
      return changed ? next : value
    }
    if (!isObject(value)) return value as JsonValue
    if (value.id === event.id && carriesProgress(value)) return applyProgress(value, event)
    let next: Json | null = null
    for (const [key, item] of Object.entries(value)) {
      const patched = walk(item)
      if (patched !== item) {
        next ??= { ...value }
        next[key] = patched
      }
    }
    return next ?? value
  }
  return walk(data) as T
}

const DOWNLOAD_ROOTS: QueryKey[] = [
  queryKeys.downloadTasksRoot,
  queryKeys.nodeTasks.root,
  queryKeys.availability.root,
  queryKeys.requests.root,
]
const LIBRARY_ROOTS: QueryKey[] = [queryKeys.books.drive.books.slice(0, 2), queryKeys.music.drive.albums.slice(0, 2)]

const ROOTS_BY_EVENT: Record<Exclude<LiveEvent['type'], 'download.progress' | 'storage-scan.changed'>, QueryKey[]> = {
  'download.changed': [...DOWNLOAD_ROOTS, queryKeys.downloaders, ...LIBRARY_ROOTS],
  'request.changed': [queryKeys.requests.root, queryKeys.availability.root, ...LIBRARY_ROOTS],
  'downloader.changed': [queryKeys.downloaders],
  'inbox.changed': [queryKeys.inbox],
}

const LIVE_ROOTS: QueryKey[] = [...DOWNLOAD_ROOTS, queryKeys.downloaders, queryKeys.storageScans, ...LIBRARY_ROOTS]

const startsWith = (key: QueryKey, root: QueryKey) => root.every((part, index) => key[index] === part)
const isPlayAddress = (key: QueryKey) => key[0] === 'availability' && key[1] === 'play-address'

const CHANGE_DELAY_MS = 300
const SCAN_REFRESH_MS = 1500
const SUMMARY_REFRESH_MS = 10_000
const SUMMARY_ROOTS: QueryKey[] = [
  queryKeys.downloaders,
  [...queryKeys.nodeTasks.root, 'detail'],
  queryKeys.downloadOverview,
]

export function createLiveEventHandler(queryClient: QueryClient) {
  const pending = new Set<QueryKey>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let summaryRefreshedAt = 0

  const refresh = (roots: readonly QueryKey[]) => {
    const matches = (query: Query) =>
      !isPlayAddress(query.queryKey) && roots.some((root) => startsWith(query.queryKey, root))
    return queryClient.invalidateQueries({ predicate: matches })
  }
  const flush = () => {
    timer = null
    const roots = [...pending]
    pending.clear()
    void refresh(roots)
  }

  return {
    handle(event: LiveEvent) {
      if (event.type === 'storage-scan.changed') {
        scanTimer ??= setTimeout(() => {
          scanTimer = null
          void queryClient.invalidateQueries({ queryKey: queryKeys.storageScans }, { cancelRefetch: false })
        }, SCAN_REFRESH_MS)
        return
      }
      if (event.type === 'download.progress') {
        for (const root of DOWNLOAD_ROOTS) {
          queryClient.setQueriesData({ queryKey: root }, (data: unknown) =>
            data === undefined ? data : patchDownloadProgress(data, event),
          )
        }
        const now = Date.now()
        if (now - summaryRefreshedAt >= SUMMARY_REFRESH_MS) {
          summaryRefreshedAt = now
          void refresh(SUMMARY_ROOTS)
        }
        return
      }
      for (const root of ROOTS_BY_EVENT[event.type] ?? []) pending.add(root)
      timer ??= setTimeout(flush, CHANGE_DELAY_MS)
    },
    resync() {
      return refresh(LIVE_ROOTS)
    },
    dispose() {
      if (scanTimer) clearTimeout(scanTimer)
      scanTimer = null
      if (timer) clearTimeout(timer)
      timer = null
      pending.clear()
    },
  }
}

const PING_MS = 30_000
const RETRY_MIN_MS = 1_000
const RETRY_MAX_MS = 60_000

export function connectLive(queryClient: QueryClient, url = liveUrl()): () => void {
  const handler = createLiveEventHandler(queryClient)
  let socket: WebSocket | null = null
  let ping: ReturnType<typeof setInterval> | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let delay = RETRY_MIN_MS
  let stopped = false
  let checkingSession = false

  const halt = () => {
    stopped = true
    if (retry) clearTimeout(retry)
    retry = null
    handler.dispose()
  }

  const scheduleRetry = () => {
    if (stopped || retry) return
    retry = setTimeout(open, delay)
    delay = Math.min(delay * 2, RETRY_MAX_MS)
  }

  const afterRefusedReconnect = async () => {
    if (stopped || checkingSession) return
    checkingSession = true
    try {
      const session = await getSession()
      if (stopped) return
      if (!session.user) {
        queryClient.setQueryData(sessionQueryKey, session)
        halt()
        return
      }
    } catch {
    } finally {
      checkingSession = false
    }
    scheduleRetry()
  }

  const down = (refusedReconnect: boolean) => {
    if (ping) clearInterval(ping)
    ping = null
    socket = null
    if (connected) {
      setConnected(false)
      void handler.resync()
    }
    if (stopped) return
    if (refusedReconnect) {
      void afterRefusedReconnect()
      return
    }
    scheduleRetry()
  }

  function open() {
    retry = null
    const ws = new WebSocket(url)
    socket = ws
    let opened = false
    ws.addEventListener('open', () => {
      opened = true
      delay = RETRY_MIN_MS
      setConnected(true)
      void handler.resync()
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING_MS)
    })
    ws.addEventListener('message', (message) => {
      if (typeof message.data !== 'string' || message.data === 'pong') return
      const event = parseLiveEvent(message.data)
      if (event) handler.handle(event)
    })
    ws.addEventListener('close', () => {
      if (socket === ws) down(!opened)
    })
  }

  open()
  return () => {
    halt()
    const ws = socket
    socket = null
    if (ping) clearInterval(ping)
    ws?.close(1000, 'Signed out')
    setConnected(false)
  }
}

function liveUrl() {
  const url = new URL('/api/live', window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}
