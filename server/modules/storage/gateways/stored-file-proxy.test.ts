import { describe, expect, it, vi } from 'vitest'
import { createStoredFileProxy } from './stored-file-proxy'

describe('stored file proxy', () => {
  it('passes the range on with the authorization and returns the storage answer', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('abcd', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-3/10', 'Content-Type': 'video/mp4', 'Set-Cookie': 'x=1' },
        }),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch)
    const response = await proxy.fetch(
      { url: 'https://drive.example.test/f?alt=media', headers: { Authorization: 'Bearer t' } },
      { method: 'GET', range: 'bytes=0-3' },
    )
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('abcd')
    expect(response.headers.get('content-range')).toBe('bytes 0-3/10')
    expect(response.headers.get('set-cookie')).toBeNull()
    const sent = new Headers(fetchMock.mock.calls[0][1]?.headers)
    expect(sent.get('Authorization')).toBe('Bearer t')
    expect(sent.get('Range')).toBe('bytes=0-3')
  })

  it('answers a HEAD request without a body and sends no range when the player asked for none', async () => {
    const fetchMock = vi.fn(async () => new Response('ignored', { headers: { 'Content-Length': '10' } }))
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch)
    const response = await proxy.fetch({ url: 'https://drive.example.test/f', headers: {} }, { method: 'HEAD' })
    expect(response.body).toBeNull()
    expect(response.headers.get('content-length')).toBe('10')
    expect(new Headers((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit['headers']).has('Range')).toBe(false)
  })

  it('keeps the storage ETag strong by forbidding transforms only when it forwards one', async () => {
    const proxy = createStoredFileProxy(
      (async () =>
        new Response('x', { headers: { ETag: '"v1"', 'Cache-Control': 'public' } })) as unknown as typeof fetch,
    )
    const tagged = await proxy.fetch({ url: 'https://drive.example.test/f', headers: {} }, { method: 'GET' })
    expect(tagged.headers.get('etag')).toBe('"v1"')
    expect(tagged.headers.get('cache-control')).toBe('no-transform')

    const untagged = await createStoredFileProxy((async () => new Response('x')) as unknown as typeof fetch).fetch(
      { url: 'https://drive.example.test/f', headers: {} },
      { method: 'GET' },
    )
    expect(untagged.headers.has('cache-control')).toBe(false)
  })

  it('answers a HEAD from a GET when the link is signed for GET only', async () => {
    let cancelled = false
    const fetchMock = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true
            },
          }),
          { headers: { 'Content-Length': '10' } },
        ),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch)
    const response = await proxy.fetch(
      { url: 'https://download.example.test/f', headers: {}, getOnly: true },
      { method: 'HEAD' },
    )
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ method: 'GET' })
    expect(response.body).toBeNull()
    expect(response.headers.get('content-length')).toBe('10')
    expect(cancelled).toBe(true)
  })
})

it('does not follow a storage redirect or return its location or body to a player', async () => {
  const fetchMock = vi.fn(
    async () => new Response('private', { status: 302, headers: { Location: 'https://other.test/' } }),
  )
  const result = await createStoredFileProxy(fetchMock).fetch(
    { url: 'https://drive.test/video', headers: { Cookie: 'session=sensitive' } },
    { method: 'GET' },
  )
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
    'https://drive.test/video',
    expect.objectContaining({ redirect: 'manual' }),
  )
  expect(result.status).toBe(502)
  expect(result.headers.has('location')).toBe(false)
  expect(await result.text()).toBe('')
})

it.each([
  300, 302, 304, 399, 400,
])('keeps credentials on the original host and safely handles HTTP %i', async (status) => {
  const cancel = vi.fn()
  const fetchMock = vi.fn(
    async () => new Response(status === 304 || status === 302 ? null : new ReadableStream({ cancel }), { status }),
  )
  const response = await createStoredFileProxy(fetchMock).fetch(
    { url: 'https://drive.test/file', headers: { Authorization: 'Bearer secret' } },
    { method: 'GET' },
  )
  const blocked = status === 300 || status === 302 || status === 399
  expect(fetchMock).toHaveBeenCalledWith('https://drive.test/file', expect.objectContaining({ redirect: 'manual' }))
  expect(response.status).toBe(blocked ? 502 : status)
  expect(cancel).toHaveBeenCalledTimes(blocked && status !== 302 ? 1 : 0)
  await response.body?.cancel()
})

it('preserves CDN redirects for storage links that carry no additional credentials', async () => {
  const fetchMock = vi.fn(async () => new Response('ok'))
  await createStoredFileProxy(fetchMock).fetch(
    { url: 'https://drive.test/video', headers: {} },
    { method: 'GET', range: 'bytes=0-10' },
  )
  expect(fetchMock).toHaveBeenCalledWith('https://drive.test/video', expect.objectContaining({ redirect: 'follow' }))
})
