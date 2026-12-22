import type { SecretSealer } from '@server/modules/platform'
import type { StoredFileAccess, StoredFileAccessCache } from '../ports'

const CACHE_KEY_ORIGIN = 'https://stored-file-access.app.internal'
const MEMORY_LIMIT = 256

interface Entry {
  access: StoredFileAccess
  expiresAt: number
}

const isolateMemory = new Map<string, Entry>()

export function resetStoredFileAccessCache() {
  isolateMemory.clear()
}

export function createStoredFileAccessCache(input: {
  cache: Cache | undefined
  sealer: SecretSealer
  memory?: Map<string, Entry>
  now?: () => number
}): StoredFileAccessCache {
  const memory = input.memory ?? isolateMemory
  const now = input.now ?? Date.now

  function remember(key: string, entry: Entry) {
    memory.delete(key)
    memory.set(key, entry)
    while (memory.size > MEMORY_LIMIT) {
      const oldest = memory.keys().next().value
      if (oldest === undefined) break
      memory.delete(oldest)
    }
  }

  return {
    async get(key) {
      const held = memory.get(key)
      if (held && held.expiresAt > now()) return held.access
      if (held) memory.delete(key)
      if (!input.cache) return null
      try {
        const response = await input.cache.match(await cacheUrl(key))
        if (!response) return null
        const entry = toEntry(await input.sealer.open(await response.text()))
        if (!entry || entry.expiresAt <= now()) return null
        remember(key, entry)
        return entry.access
      } catch {
        return null
      }
    },

    async put(key, access, ttlSeconds) {
      const entry: Entry = { access, expiresAt: now() + ttlSeconds * 1000 }
      remember(key, entry)
      if (!input.cache) return
      try {
        await input.cache.put(
          await cacheUrl(key),
          new Response(await input.sealer.seal(entry), {
            headers: { 'Content-Type': 'text/plain', 'Cache-Control': `max-age=${ttlSeconds}` },
          }),
        )
      } catch {
        return
      }
    },
  }
}

async function cacheUrl(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${CACHE_KEY_ORIGIN}/${hex}`
}

function toEntry(value: unknown): Entry | null {
  if (!isRecord(value) || typeof value.expiresAt !== 'number' || !isRecord(value.access)) return null
  const access = value.access
  if (access.kind === 'redirect' && typeof access.location === 'string') {
    return { access: { kind: 'redirect', location: access.location }, expiresAt: value.expiresAt }
  }
  if ((access.kind === 'proxy' || access.kind === 'hls') && isRecord(access.request)) {
    const { url, headers = {}, getOnly, hls } = access.request
    if (typeof url !== 'string' || !isRecord(headers)) return null
    if (!Object.values(headers).every((header) => typeof header === 'string')) return null
    const domains = isRecord(hls) && Array.isArray(hls.domains) ? hls.domains : null
    if (access.kind === 'hls' && !domains?.every((domain) => typeof domain === 'string')) return null
    return {
      access: {
        kind: access.kind,
        request: {
          url,
          headers: headers as Record<string, string>,
          ...(getOnly === true ? { getOnly: true } : {}),
          ...(access.kind === 'hls' ? { hls: { domains: domains as string[] } } : {}),
        },
      },
      expiresAt: value.expiresAt,
    }
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
