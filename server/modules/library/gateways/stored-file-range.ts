import type { PlayTarget } from '@tftt/airfin-core'

const RANGE_TIMEOUT_MS = 15_000

export async function readStoredRange(
  target: PlayTarget,
  offset: number,
  length: number,
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<Uint8Array | null> {
  const end = offset + length - 1
  const headers = new Headers(target.mode === 'proxy' ? target.headers : undefined)
  headers.set('Range', `bytes=${offset}-${end}`)
  const response = await fetchImpl(target.url, { headers, signal: AbortSignal.timeout(RANGE_TIMEOUT_MS) })
  const range = response.headers.get('content-range')
  if (response.status !== 206 || !response.body || (range && !range.startsWith(`bytes ${offset}-${end}/`))) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(length)
  let received = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return received === length ? bytes : null
      if (received + value.length > length) return null
      bytes.set(value, received)
      received += value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
