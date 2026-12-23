const ORIGINAL_FETCH = Symbol.for('airtrove.api-tests.original-fetch')

export function installApiTestNetworkGuard(): void {
  const host = globalThis as unknown as Record<symbol, typeof fetch | undefined>
  if (host[ORIGINAL_FETCH]) return
  host[ORIGINAL_FETCH] = globalThis.fetch
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return Promise.reject(new TypeError(`API tests do not allow outbound network requests: ${url}`))
  }
}
