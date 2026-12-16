import { describe, expect, it, vi } from 'vitest'
import { parseMusicProxy } from '../../domain/music-proxy'
import { MusicProxyError, proxyFetch, type SocketConnect } from './proxy-fetch'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const API = 'https://u.y.qq.com/cgi-bin/musicu.fcg'

type Reply = string | number[]

function fakeSocket(answer: (written: Uint8Array, index: number) => Reply[]) {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const written: Uint8Array[] = []
  const socket = {
    written,
    text: () => written.map((chunk) => decoder.decode(chunk)).join(''),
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
    upgraded: false,
    secureTransport: 'starttls' as const,
    close: vi.fn(async () => {
      try {
        controller?.close()
      } catch {}
    }),
    startTls: vi.fn(),
  }
  return socket
}

function tunnel(plain: ReturnType<typeof fakeSocket>, secure: ReturnType<typeof fakeSocket>) {
  plain.startTls.mockReturnValue(secure)
  const connect = vi.fn(() => plain as unknown as Socket)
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
  it('signs in to a SOCKS5 proxy, secures the connection to the service itself and reads a chunked answer', async () => {
    const plain = fakeSocket((_written, index) => [
      [
        [5, 2],
        [1, 0],
        [5, 0, 0, 1, 10, 0, 0, 1, 4, 56],
      ][index] ?? [],
    ])
    const secure = fakeSocket(() => [
      'HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nSet-',
      'Cookie: b=2\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{"co\r\n',
      '7\r\nde": 0}\r\n0\r\n\r\n',
    ])
    const { connect, load } = tunnel(plain, secure)

    const response = await proxyFetch(proxy('socks5://listener:s%40cret@203.0.113.9:1080'), load)(API, post())

    expect(connect).toHaveBeenCalledWith(
      { hostname: '203.0.113.9', port: 1080 },
      { secureTransport: 'starttls', allowHalfOpen: false },
    )
    expect(plain.written.map((chunk) => [...chunk])).toEqual([
      [5, 1, 2],
      [1, 8, ...encoder.encode('listener'), 6, ...encoder.encode('s@cret')],
      [5, 1, 0, 3, 10, ...encoder.encode('u.y.qq.com'), 1, 187],
    ])
    expect(plain.startTls).toHaveBeenCalledWith({ expectedServerHostname: 'u.y.qq.com' })
    const request = secure.text()
    expect(request.startsWith('POST /cgi-bin/musicu.fcg HTTP/1.1\r\n')).toBe(true)
    expect(request).toContain('host: u.y.qq.com\r\n')
    expect(request).toContain('cookie: uin=1\r\n')
    expect(request).toContain('content-length: 9\r\n')
    expect(request.endsWith('\r\n\r\n{"req":1}')).toBe(true)
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
    expect(await response.json()).toEqual({ code: 0 })
    expect(secure.close).toHaveBeenCalled()
  })

  it('asks an HTTP proxy to connect with its credentials and reads an answer of known length', async () => {
    const plain = fakeSocket(() => ['HTTP/1.1 200 Connection established\r\n\r\n'])
    const secure = fakeSocket(() => ['HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"code":0}\n'])
    const { load } = tunnel(plain, secure)

    const response = await proxyFetch(proxy('http://listener:secret@proxy.example:8080'), load)(API, post())

    expect(plain.text()).toBe(
      `CONNECT u.y.qq.com:443 HTTP/1.1\r\nHost: u.y.qq.com:443\r\nProxy-Authorization: Basic ${btoa('listener:secret')}\r\n\r\n`,
    )
    expect(await response.json()).toEqual({ code: 0 })
  })

  it('says why the proxy did not connect', async () => {
    const refused = (reply: Reply[]) => {
      const plain = fakeSocket(() => reply)
      return tunnel(
        plain,
        fakeSocket(() => []),
      ).load
    }
    await expect(
      proxyFetch(proxy('http://proxy.example:8080'), refused(['HTTP/1.1 407 Proxy Authentication Required\r\n\r\n']))(
        API,
        post(),
      ),
    ).rejects.toThrow(new MusicProxyError('The proxy refused the user name or password.'))
    await expect(
      proxyFetch(
        proxy('socks5://proxy.example'),
        async () =>
          tunnel(
            fakeSocket((_written, index) => [
              [
                [5, 0],
                [5, 5, 0, 1, 0, 0, 0, 0, 0, 0],
              ][index] ?? [],
            ]),
            fakeSocket(() => []),
          ).connect as unknown as SocketConnect,
      )(API, post()),
    ).rejects.toThrow('could not reach u.y.qq.com (SOCKS5 reply 5)')
    await expect(
      proxyFetch(proxy('socks5://proxy.example'), refused([]))('http://u.y.qq.com/', post()),
    ).rejects.toThrow('Only HTTPS')
  })

  it('gives up when the request times out and closes the connection', async () => {
    const plain = fakeSocket(() => ['HTTP/1.1 200 OK\r\n\r\n'])
    const secure = fakeSocket(() => [])
    const { load } = tunnel(plain, secure)
    const controller = new AbortController()
    const pending = proxyFetch(proxy('http://proxy.example:8080'), load)(API, post(controller.signal))
    await vi.waitFor(() => expect(secure.written).toHaveLength(1))
    controller.abort(new Error('timed out'))
    await expect(pending).rejects.toThrow('timed out')
    expect(secure.close).toHaveBeenCalled()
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
