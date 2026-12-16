import { describe, expect, it, vi } from 'vitest'
import { parseMusicProxy } from '../../domain/music-proxy'
import { MusicProxyError, proxyFetch, type SocketConnect } from './proxy-fetch'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const API = 'http://u.y.qq.com/cgi-bin/musicu.fcg'

type Reply = string | number[]

function fakeSocket(answer: (written: Uint8Array, index: number) => Reply[]) {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const written: Uint8Array[] = []
  return {
    written,
    text: (from = 0) =>
      written
        .slice(from)
        .map((chunk) => decoder.decode(chunk))
        .join(''),
    readable: new ReadableStream<Uint8Array>({
      start(started) {
        controller = started
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        written.push(chunk)
        for (const reply of answer(chunk, written.length - 1)) {
          controller?.enqueue(typeof reply === 'string' ? encoder.encode(reply) : Uint8Array.from(reply))
        }
      },
    }),
    closed: Promise.resolve(),
    opened: Promise.resolve(),
    close: vi.fn(async () => {
      try {
        controller?.close()
      } catch {}
    }),
  }
}

function through(socket: ReturnType<typeof fakeSocket>) {
  const connect = vi.fn(() => socket as unknown as Socket)
  return { connect, load: async () => connect as unknown as SocketConnect }
}

function proxy(url: string) {
  const parsed = parseMusicProxy(url)
  if (!parsed) throw new Error(`Not a proxy: ${url}`)
  return parsed
}

const post = (signal?: AbortSignal): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: 'uin=1' },
  body: '{"req":1}',
  signal,
})

describe('music service proxy [spec: music/get/qq-music-source]', () => {
  it('signs in to a SOCKS5 proxy, opens a connection to the service through it and reads a chunked answer', async () => {
    const socket = fakeSocket((_written, index) => [
      ...([[[5, 2]], [[1, 0]], [[5, 0, 0, 1, 10, 0, 0, 1, 0, 80]]][index] ?? []),
      ...(index === 3
        ? [
            'HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-',
            'Cookie: b=2\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{"co\r\n',
            '7\r\nde": 0}\r\n0\r\n\r\n',
          ]
        : []),
    ])
    const { connect, load } = through(socket)

    const response = await proxyFetch(proxy('socks5://listener:s%40cret@203.0.113.9:1080'), load)(API, post())

    expect(connect).toHaveBeenCalledWith({ hostname: '203.0.113.9', port: 1080 }, { allowHalfOpen: false })
    expect(socket.written.slice(0, 3).map((chunk) => [...chunk])).toEqual([
      [5, 1, 2],
      [1, 8, ...encoder.encode('listener'), 6, ...encoder.encode('s@cret')],
      [5, 1, 0, 3, 10, ...encoder.encode('u.y.qq.com'), 0, 80],
    ])
    const request = socket.text(3)
    expect(request.startsWith('POST /cgi-bin/musicu.fcg HTTP/1.1\r\n')).toBe(true)
    expect(request).toContain('host: u.y.qq.com\r\n')
    expect(request).toContain('cookie: uin=1\r\n')
    expect(request).toContain('content-length: 9\r\n')
    expect(request).not.toContain('proxy-authorization')
    expect(request.endsWith('\r\n\r\n{"req":1}')).toBe(true)
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
    expect(await response.json()).toEqual({ code: 0 })
    expect(socket.close).toHaveBeenCalled()
  })

  it('asks an HTTP proxy for the full address with its credentials and reads an answer of known length', async () => {
    const socket = fakeSocket(() => ['HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"code":0}\n'])

    const response = await proxyFetch(proxy('http://listener:secret@proxy.example:8080'), through(socket).load)(
      API,
      post(),
    )

    const request = socket.text()
    expect(request.startsWith(`POST ${API} HTTP/1.1\r\n`)).toBe(true)
    expect(request).toContain(`proxy-authorization: Basic ${btoa('listener:secret')}\r\n`)
    expect(await response.json()).toEqual({ code: 0 })
  })

  it('says why the proxy did not carry the request', async () => {
    const refused = (reply: Reply[]) => through(fakeSocket(() => reply)).load
    await expect(
      proxyFetch(proxy('http://proxy.example:8080'), refused(['HTTP/1.1 407 Proxy Authentication Required\r\n\r\n']))(
        API,
        post(),
      ),
    ).rejects.toThrow(new MusicProxyError('The proxy refused the user name or password.'))
    await expect(
      proxyFetch(
        proxy('socks5://proxy.example'),
        through(
          fakeSocket((_written, index) => [
            [
              [5, 0],
              [5, 5, 0, 1, 0, 0, 0, 0, 0, 0],
            ][index] ?? [],
          ]),
        ).load,
      )(API, post()),
    ).rejects.toThrow('could not reach u.y.qq.com (SOCKS5 reply 5)')
    await expect(
      proxyFetch(proxy('socks5://proxy.example'), refused([]))('https://u.y.qq.com/', post()),
    ).rejects.toThrow('plain HTTP requests only')
  })

  it('gives up when the request times out and closes the connection', async () => {
    const socket = fakeSocket(() => [])
    const controller = new AbortController()
    const pending = proxyFetch(proxy('http://proxy.example:8080'), through(socket).load)(API, post(controller.signal))
    await vi.waitFor(() => expect(socket.written).toHaveLength(1))
    controller.abort(new Error('timed out'))
    await expect(pending).rejects.toThrow('timed out')
    expect(socket.close).toHaveBeenCalled()
  })
})

describe('music service proxy address [spec: music/get/qq-music-source]', () => {
  it('reads HTTP and SOCKS5 proxy addresses and nothing else', () => {
    expect(parseMusicProxy('socks5://[2001:db8::1]')).toEqual({
      protocol: 'socks5',
      hostname: '2001:db8::1',
      port: 1080,
      username: '',
      password: '',
    })
    expect(parseMusicProxy('http://proxy.example/')).toMatchObject({ protocol: 'http', port: 80 })
    for (const value of ['https://proxy.example', 'http://proxy.example/path', 'socks5://proxy.example?x=1', 'proxy']) {
      expect(parseMusicProxy(value)).toBeNull()
    }
  })
})
