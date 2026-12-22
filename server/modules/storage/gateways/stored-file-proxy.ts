import type { StoredFileProxy } from '../ports'

const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']

export function createStoredFileProxy(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): StoredFileProxy {
  return {
    async fetch(request, input) {
      const headers = new Headers(request.headers)
      const redirect = Object.keys(request.headers).length === 0 ? 'follow' : 'manual'
      if (input.range) headers.set('Range', input.range)
      const method = request.getOnly ? 'GET' : input.method
      const upstream = await fetchImpl(request.url, {
        method,
        headers,
        redirect,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        await upstream.body?.cancel()
        return new Response(null, { status: 502 })
      }
      if (input.method === 'HEAD' && method === 'GET') await upstream.body?.cancel()
      const responseHeaders = new Headers()
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers.get(name)
        if (value) responseHeaders.set(name, value)
      }
      if (responseHeaders.has('etag')) responseHeaders.set('cache-control', 'no-transform')
      return new Response(input.method === 'HEAD' ? null : upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      })
    },
  }
}

export const storedFileProxy: StoredFileProxy = createStoredFileProxy()
