import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { expect, it, vi } from 'vitest'

it('[spec: upload-lines/pipeline] [spec: upload-lines/retry] holds later parts across a failure and replays only confirmed receipts', async () => {
  const relay = createDeps(env).driveRelay!
  const accepted: string[] = []
  let refuse = true
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    expect(request.headers.has('X-Airtrove-Part')).toBe(false)
    expect(request.headers.has('X-Airtrove-Expiry')).toBe(false)
    if (request.method === 'GET') return new Response('movie')
    const value = await request.text()
    if (value === 'a1' && refuse) {
      refuse = false
      return new Response(null, { status: 503 })
    }
    accepted.push(value)
    return new Response(null, { headers: { ETag: value } })
  })
  const line = (session: string, part: number) => relay('apac-se', { session, part, expiresAt: Date.now() + 60000 })
  const start = (session: string, part: number) =>
    line(session, part)('https://upload.internal/start', { method: 'POST' })
  const put = (session: string, part: number) =>
    line(session, part)('https://drive.test/part', { method: 'PUT', body: session + part })
  try {
    expect((await start('a', 1)).status).toBe(204)
    const waiting = [5, 4, 3, 2].map((n) => put('a', n))
    expect((await put('a', 4)).status).toBe(503)
    expect((await put('a', 1)).status).toBe(503)
    expect(accepted).toEqual([])
    expect(await (await relay('apac-se')('https://drive.test/movie')).text()).toBe('movie')
    await start('b', 7)
    expect((await put('b', 7)).ok).toBe(true)
    expect((await put('a', 1)).ok).toBe(true)
    expect((await Promise.all(waiting)).map((r) => r.headers.get('etag'))).toEqual(['a5', 'a4', 'a3', 'a2'])
    expect((await put('a', 2)).headers.get('etag')).toBe('a2')
    expect((await put('a', 6)).ok).toBe(true)
    expect(accepted).toEqual(['b7', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'])
  } finally {
    vi.unstubAllGlobals()
  }
})
