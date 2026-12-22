import { type ByteRange, rangeBytes, rangeHeader } from '@server/kernel/byte-range'
import { ResourceUpstreamError } from '@server/kernel/errors'
import type { ShareFile, ShareInput, StorageDeps, StoredFileAccess, StoredFileProxy } from '../ports'
import { resolveStorageConfig } from './storages'
import { requireStorageGateway } from './stored-files'

export type Landing = 'passed' | 'failed' | 'unread'

export type ReadRange = (range: ByteRange, signal: AbortSignal) => Promise<Uint8Array | null>

export type LandingCheck = (read: ReadRange, sizeBytes: number, signal: AbortSignal) => Promise<Landing>

export type LandingDeps = StorageDeps & { storedFileProxy: StoredFileProxy }

const RANGES = 3
const RANGE_BYTES = 64 * 1024
const TIME_LIMIT_MS = 20_000

export function landedRanges(
  deps: { storedFileProxy: StoredFileProxy },
  open: () => Promise<StoredFileAccess | null>,
  sizeBytes: number,
): ReadRange {
  let access: Promise<StoredFileAccess | null> | undefined
  return async (range, signal) => {
    try {
      access ??= open()
      const opened = await access
      if (!opened || opened.kind === 'hls') return null
      const request = opened.kind === 'redirect' ? { url: opened.location, headers: {}, getOnly: true } : opened.request
      const response = await deps.storedFileProxy.fetch(request, { method: 'GET', range: rangeHeader(range), signal })
      const bytes = await rangeBytes(response, range, sizeBytes)
      if (!bytes) warnUnread(`The drive answered HTTP ${response.status}`)
      return bytes
    } catch (error) {
      if (!signal.aborted) warnUnread(error instanceof ResourceUpstreamError ? error.message : errorClass(error))
      return null
    }
  }
}

function warnUnread(reason: string): void {
  console.warn(JSON.stringify({ event: 'hash_cache.landing.unread', reason }))
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError'
}

// [spec: downloads/hash-cache/landing-checked]
export async function checkLanding(check: LandingCheck, read: ReadRange, sizeBytes: number): Promise<Landing> {
  const stopped = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<Landing>((resolve) => {
    timer = setTimeout(() => resolve('unread'), TIME_LIMIT_MS)
  })
  try {
    return await Promise.race([check(read, sizeBytes, stopped.signal), limit])
  } catch (error) {
    warnUnread(errorClass(error))
    return 'unread'
  } finally {
    clearTimeout(timer)
    stopped.abort()
  }
}

export function sameAsShare(
  deps: LandingDeps,
  credentialsSecret: string,
  source: { storageId: string; share: ShareInput; file: ShareFile },
): LandingCheck {
  return async (readLanded, sizeBytes, signal) => {
    const { config } = await resolveStorageConfig(deps, credentialsSecret, source.storageId)
    const gateway = requireStorageGateway(deps, config.kind)
    if (!gateway.readShareRanges) return 'unread'
    const length = Math.min(RANGE_BYTES, sizeBytes)
    const ranges = Array.from({ length: RANGES }, () => ({
      offset: Math.floor(Math.random() * (sizeBytes - length + 1)),
      length,
    }))
    const [landed, shared] = await Promise.all([
      Promise.all(ranges.map((range) => readLanded(range, signal))),
      gateway.readShareRanges(config, { ...source.share, file: source.file, ranges, signal }),
    ])
    const results = landed.map((bytes, index) => compare(bytes, shared[index]))
    if (results.includes('failed')) return 'failed'
    return results.includes('unread') ? 'unread' : 'passed'
  }
}

function compare(landed: Uint8Array | null, shared: Uint8Array | null): Landing {
  if (!landed || !shared) return 'unread'
  return landed.every((byte, index) => byte === shared[index]) ? 'passed' : 'failed'
}
