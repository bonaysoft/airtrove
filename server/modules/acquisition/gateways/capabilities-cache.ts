import type { IndexerCapabilities } from '../ports'

const LIFETIME_MS = 300_000
const LIMIT = 128

export function capabilitiesCache() {
  const known = new Map<string, { capabilities: IndexerCapabilities; until: number }>()

  async function keyOf(parts: string[]) {
    const bytes = new TextEncoder().encode(JSON.stringify(parts))
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).join('.')
  }

  function keep(id: string, capabilities: IndexerCapabilities) {
    known.delete(id)
    if (known.size >= LIMIT) known.delete(known.keys().next().value!)
    known.set(id, { capabilities, until: Date.now() + LIFETIME_MS })
    return capabilities
  }

  return {
    async read(parts: string[], refresh: boolean, load: () => Promise<IndexerCapabilities>) {
      const id = await keyOf(parts)
      const entry = known.get(id)
      if (!refresh && entry && entry.until > Date.now()) return entry.capabilities
      return keep(id, await load())
    },
    async keep(parts: string[], capabilities: IndexerCapabilities) {
      return keep(await keyOf(parts), capabilities)
    },
  }
}
