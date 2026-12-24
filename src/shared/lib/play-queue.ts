import type { PlaylistEntry } from '@shared/types/shelf'
import { episodeWatchPath } from '@/shared/lib/episode-play'

const STORAGE_KEY = 'play-queue'

export interface QueueItem {
  path: string
  label: string
  stillUrl: string | null
}

interface StoredQueue {
  id: string
  items: QueueItem[]
}

export function entryWatchPath(entry: PlaylistEntry): string | null {
  if (entry.kind === 'movie') return `/watch/movie/${entry.tmdbId}`
  if (entry.kind === 'episode' && entry.seasonNumber !== null && entry.episodeNumber !== null) {
    return episodeWatchPath(entry.tmdbId, entry.seasonNumber, entry.episodeNumber)
  }
  return null
}

function stillUrl(entry: PlaylistEntry): string | null {
  return entry.kind === 'movie' || entry.kind === 'episode' ? entry.backdropUrl : null
}

export function queueItems<Entry extends PlaylistEntry>(
  entries: Entry[],
  label: (entry: Entry) => string,
  shuffle = false,
  random: () => number = Math.random,
): QueueItem[] {
  const items = entries.flatMap((entry) => {
    const path = entryWatchPath(entry)
    return path ? [{ path, label: label(entry), stillUrl: stillUrl(entry) }] : []
  })
  if (!shuffle) return items
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    ;[items[index], items[swap]] = [items[swap] as QueueItem, items[index] as QueueItem]
  }
  return items
}

export function startQueue(id: string, items: QueueItem[]): string | null {
  const [first] = items
  if (!first) return null
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ id, items } satisfies StoredQueue))
  } catch {}
  return queuedPath(first.path, id)
}

export function nextInQueue(queueId: string | null, path: string): QueueItem | null {
  if (!queueId) return null
  let queue: StoredQueue | null = null
  try {
    queue = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as StoredQueue | null
  } catch {
    return null
  }
  if (!queue || queue.id !== queueId) return null
  const index = queue.items.findIndex((item) => item.path === path)
  const next = index >= 0 ? queue.items[index + 1] : undefined
  return next ? { ...next, path: queuedPath(next.path, queueId) } : null
}

function queuedPath(path: string, queueId: string): string {
  return `${path}?queue=${encodeURIComponent(queueId)}`
}
