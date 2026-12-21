import type { IndexerCapabilities } from '../ports'

const LIFETIME_MS = 300_000
const LIMIT = 128

export function capabilitiesCache<T = IndexerCapabilities>() {
  const known = new Map<string, { capabilities: T; until: number }>()

  async function keyOf(parts: string[]) {
    const bytes = new TextEncoder().encode(JSON.stringify(parts))
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).join('.')
  }

  function keep(id: string, capabilities: T) {
    known.delete(id)
    if (known.size >= LIMIT) known.delete(known.keys().next().value!)
    known.set(id, { capabilities, until: Date.now() + LIFETIME_MS })
    return capabilities
  }

  return {
    async read(parts: string[], refresh: boolean, load: () => Promise<T>) {
      const id = await keyOf(parts)
      const entry = known.get(id)
      if (!refresh && entry && entry.until > Date.now()) return entry.capabilities
      return keep(id, await load())
    },
    async keep(parts: string[], capabilities: T) {
      return keep(await keyOf(parts), capabilities)
    },
  }
}
