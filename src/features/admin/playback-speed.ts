import type { PlaybackRoute } from '@shared/types/storage'

const FIRST_BYTE_LIMIT_MS = 15_000
const READ_MS = 6000
const BURST_MS = 2000

export type LineSpeed = { status: 'timed'; bytesPerSecond: number } | { status: 'untimeable' } | { status: 'failed' }

export function steadySpeed(reads: readonly { at: number; bytes: number }[]): number {
  const end = reads.at(-1)?.at ?? 0
  const from = end > BURST_MS * 1.5 ? BURST_MS : 0
  const bytes = reads.reduce((sum, read) => (read.at > from ? sum + read.bytes : sum), 0)
  return end > from ? (bytes * 1000) / (end - from) : 0
}

// [spec: cloud-drives/playback-line-tested]
export async function timeLine(storageId: string, route: PlaybackRoute, cancelled: AbortSignal): Promise<LineSpeed> {
  const stop = new AbortController()
  const signal = AbortSignal.any([cancelled, stop.signal])
  let timer = setTimeout(() => stop.abort(), FIRST_BYTE_LIMIT_MS)
  const reads: { at: number; bytes: number }[] = []
  try {
    const response = await fetch(`/api/storages/${storageId}/playback-sample?route=${route}`, {
      cache: 'no-store',
      signal,
    })
    if (response.status === 409) return { status: 'untimeable' }
    if (!response.ok || !response.body) return { status: 'failed' }
    clearTimeout(timer)
    timer = setTimeout(() => stop.abort(), READ_MS)
    const startedAt = performance.now()
    const reader = response.body.getReader()
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      reads.push({ at: performance.now() - startedAt, bytes: read.value.length })
    }
  } catch (error) {
    if (cancelled.aborted) throw error
    if (!stop.signal.aborted) return { status: route === 'direct' && reads.length === 0 ? 'untimeable' : 'failed' }
  } finally {
    clearTimeout(timer)
    stop.abort()
  }
  const bytesPerSecond = steadySpeed(reads)
  return bytesPerSecond > 0 ? { status: 'timed', bytesPerSecond } : { status: 'failed' }
}
