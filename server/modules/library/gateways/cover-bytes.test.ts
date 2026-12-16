import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchNeteaseCoverBytes, isNeteaseCoverUrl, readResponseBytes } from './cover-bytes'

function streamOf(...chunks: number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
      controller.close()
    },
  })
}

function stubFetch(...responses: Response[]) {
  const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) => {
    const next = responses.shift()
    if (!next) throw new Error('unexpected fetch')
    return next
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const requested = (fetchMock: ReturnType<typeof stubFetch>) => fetchMock.mock.calls.map(([url]) => String(url))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readResponseBytes', () => {
  it('joins the chunks of a body in order', async () => {
    const bytes = await readResponseBytes(new Response(streamOf([1, 2], [3], [4, 5, 6])), 6)
    expect([...(bytes ?? [])]).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('stops at the limit and gives nothing', async () => {
    expect(await readResponseBytes(new Response(streamOf([1, 2], [3, 4])), 3)).toBeNull()
  })

  it('reads a response without a body as empty', async () => {
    expect([...((await readResponseBytes(new Response(null), 1)) ?? [1])]).toEqual([])
  })
})

describe('isNeteaseCoverUrl', () => {
  it.each([
    'https://p1.music.126.net/a.jpg',
    'http://music.126.net/a.jpg',
    'https://y.music.163.com/a.jpg',
    'https://music.163.com/a.jpg',
    'https://p1.music.126.net:443/a.jpg',
    'http://p1.music.126.net:80/a.jpg',
    'https://p1.music.126.net:80/a.jpg',
    'http://p1.music.126.net:443/a.jpg',
  ])('trusts %s', (url) => {
    expect(isNeteaseCoverUrl(url)).toBe(true)
  })

  it.each([
    'https://img.example/a.jpg',
    'https://music.126.net.example/a.jpg',
    'https://evilmusic.126.net/a.jpg',
    'ftp://p1.music.126.net/a.jpg',
    'https://p1.music.126.net:8080/a.jpg',
    'not a url',
  ])('does not trust %s', (url) => {
    expect(isNeteaseCoverUrl(url)).toBe(false)
  })
})

describe('fetchNeteaseCoverBytes', () => {
  it('asks NetEase for the first size, over https, with its Referer', async () => {
    const fetchMock = stubFetch(new Response(streamOf([7, 8])))
    const signal = new AbortController().signal

    const bytes = await fetchNeteaseCoverBytes('http://user:pw@p1.music.126.net:80/a.jpg?param=1y1', {
      dimensions: [300, 200],
      maxBytes: 10,
      signal,
    })

    expect([...bytes]).toEqual([7, 8])
    expect(requested(fetchMock)).toEqual(['https://p1.music.126.net/a.jpg?param=300y300'])
    const init = fetchMock.mock.calls[0]?.[1]
    expect(init?.headers).toEqual({ Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0 Airtrove/0.0.1' })
    expect(init?.redirect).toBe('manual')
    expect(init?.signal).toBe(signal)
  })

  it('refuses a NetEase host on another port', async () => {
    stubFetch()
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net:8080/a.jpg', { dimensions: [300], maxBytes: 10 }),
    ).rejects.toThrow('Netease returned an untrusted cover URL.')
  })

  it('drops a port the cover URL names', async () => {
    const fetchMock = stubFetch(new Response(streamOf([1])))
    await fetchNeteaseCoverBytes('https://p1.music.126.net:80/a.jpg', { dimensions: [300], maxBytes: 10 })
    expect(requested(fetchMock)).toEqual(['https://p1.music.126.net/a.jpg?param=300y300'])
  })

  it('moves to a smaller size when a cover is declared or read over the cap', async () => {
    const fetchMock = stubFetch(
      new Response(streamOf([1]), { headers: { 'content-length': '11' } }),
      new Response(streamOf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])),
      new Response(streamOf([1]), { headers: { 'content-length': '10' } }),
    )

    const bytes = await fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', {
      dimensions: [600, 300, 130],
      maxBytes: 10,
    })

    expect([...bytes]).toEqual([1])
    expect(requested(fetchMock)).toEqual([
      'https://p1.music.126.net/a.jpg?param=600y600',
      'https://p1.music.126.net/a.jpg?param=300y300',
      'https://p1.music.126.net/a.jpg?param=130y130',
    ])
  })

  it('reads a cover whose length header is not a number', async () => {
    stubFetch(new Response(streamOf([5]), { headers: { 'content-length': 'many' } }))
    const bytes = await fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 1 })
    expect([...bytes]).toEqual([5])
  })

  it('fails when every size is over the cap', async () => {
    stubFetch(new Response(streamOf([1, 2])))
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 1 }),
    ).rejects.toThrow('Netease cover exceeds 1 bytes at every supported size.')
  })

  it('fails on an error status', async () => {
    stubFetch(new Response('gone', { status: 404 }))
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 10 }),
    ).rejects.toThrow('Music cover returned HTTP 404.')
  })

  it('follows a redirect only to another NetEase host', async () => {
    const fetchMock = stubFetch(
      new Response(null, { status: 300, headers: { location: '/b.jpg' } }),
      new Response(streamOf([9])),
    )
    const bytes = await fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 10 })
    expect([...bytes]).toEqual([9])
    expect(requested(fetchMock)).toEqual([
      'https://p1.music.126.net/a.jpg?param=300y300',
      'https://p1.music.126.net/b.jpg',
    ])

    stubFetch(new Response(null, { status: 301, headers: { location: 'https://img.example/b.jpg' } }))
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 10 }),
    ).rejects.toThrow('Netease returned an untrusted cover URL.')
  })

  it('fails on a redirect without a location, or past three redirects', async () => {
    stubFetch(new Response(null, { status: 302 }))
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 10 }),
    ).rejects.toThrow('Music cover redirect returned HTTP 302 without a location.')

    const hop = () => new Response(null, { status: 307, headers: { location: '/a.jpg' } })
    const fetchMock = stubFetch(hop(), hop(), hop(), hop())
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 10 }),
    ).rejects.toThrow('Music cover exceeded 3 redirects.')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('does not follow a 400 as a redirect', async () => {
    stubFetch(new Response(null, { status: 400 }))
    await expect(
      fetchNeteaseCoverBytes('https://p1.music.126.net/a.jpg', { dimensions: [300], maxBytes: 10 }),
    ).rejects.toThrow('Music cover returned HTTP 400.')
  })
})
