import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestOverSocket } from './socket-request'

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0
    super({
      transform(chunk, controller) {
        seen += chunk.length
        if (seen > length) throw new Error(`expected ${length} bytes, got ${seen}`)
        controller.enqueue(chunk)
      },
      flush() {
        if (seen !== length) throw new Error(`expected ${length} bytes, got ${seen}`)
      },
    })
  }
}

class TestIdentityTransformStream extends TransformStream<Uint8Array, Uint8Array> {}

interface FakeConnection {
  tlsOptions?: TlsOptions
  requestReady: Promise<string>
  push(data: string | Uint8Array): void
  end(): void
  closeCalls: number
  isClosed(): boolean
}

function fakeNetwork(options: { opened?: Promise<SocketInfo> } = {}) {
  const connections: FakeConnection[] = []
  const connect = vi.fn((_address: SocketAddress, _socketOptions?: SocketOptions) => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let request = ''
    let resolveRequest!: (text: string) => void
    const requestReady = new Promise<string>((resolve) => {
      resolveRequest = resolve
    })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
    })
    let resolveClosed!: () => void
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    let ended = false
    const closeReadable = () => {
      if (ended) return
      ended = true
      controller.close()
    }
    const connection: FakeConnection = {
      requestReady,
      push(data) {
        controller.enqueue(typeof data === 'string' ? encoder.encode(data) : data)
      },
      end() {
        closeReadable()
      },
      closeCalls: 0,
      isClosed: () => connection.closeCalls > 0,
    }
    const close = async (): Promise<void> => {
      connection.closeCalls++
      closeReadable()
      resolveClosed()
    }
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        request += decoder.decode(chunk, { stream: true })
        if (request.includes('\r\n\r\n')) resolveRequest(request)
      },
    })
    let tlsSocket: Socket
    const rawSocket: Socket = {
      readable,
      writable,
      closed: closedPromise,
      opened: options.opened ?? Promise.resolve({}),
      upgraded: false,
      secureTransport: 'starttls',
      close,
      startTls: vi.fn((tlsOptions?: TlsOptions) => {
        connection.tlsOptions = tlsOptions
        return tlsSocket
      }),
    }
    tlsSocket = {
      readable,
      writable,
      closed: closedPromise,
      opened: Promise.resolve({}),
      upgraded: true,
      secureTransport: 'on',
      close,
      startTls: () => tlsSocket,
    }
    connections.push(connection)
    return rawSocket
  })
  return { connect, connections }
}

const url = 'https://video-play-h-zb.drive.uc.cn/qv/film/media.m3u8?auth_key=one'
const name = 'video-play-h-zb.drive.uc.cn'

function stubStreams() {
  vi.stubGlobal('FixedLengthStream', TestFixedLengthStream)
  vi.stubGlobal('IdentityTransformStream', TestIdentityTransformStream)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('[spec: cloud-drives/stalled-connection-retried] socket request', () => {
  it('sends one exact GET over a socket to the given host spelling and TLS expects the lower-case host', async () => {
    stubStreams()
    const network = fakeNetwork()
    const promise = requestOverSocket(
      {
        url: 'https://video-play-h-zb.drive.uc.cn/qv/film/media.m3u8?auth_key=one&x=1',
        headers: new Headers({ Cookie: 'session=secret', Range: 'bytes=0-1023' }),
        name: 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN',
      },
      new AbortController().signal,
      network.connect,
    )
    const connection = network.connections[0]
    const request = await connection.requestReady
    expect(request).toBe(
      [
        'GET /qv/film/media.m3u8?auth_key=one&x=1 HTTP/1.1',
        'Host: video-play-h-zb.drive.uc.cn',
        'Accept-Encoding: identity',
        'Connection: close',
        'Cookie: session=secret',
        'Range: bytes=0-1023',
        '',
        '',
      ].join('\r\n'),
    )
    expect(network.connect).toHaveBeenCalledWith(
      { hostname: 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN', port: 443 },
      { secureTransport: 'starttls', allowHalfOpen: false },
    )
    expect(connection.tlsOptions).toEqual({ expectedServerHostname: 'video-play-h-zb.drive.uc.cn' })
    connection.push('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
    connection.end()
    const response = await promise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
  })

  it('reads a head split across three chunks whose last chunk already holds body bytes', async () => {
    stubStreams()
    const network = fakeNetwork()
    const promise = requestOverSocket(
      { url, headers: new Headers(), name },
      new AbortController().signal,
      network.connect,
    )
    const connection = network.connections[0]
    await connection.requestReady
    connection.push('HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\n')
    connection.push('Content-Range: bytes 0-3/10\r\nContent-Length: 4\r\n')
    connection.push('\r\nabcd')
    connection.end()
    const response = await promise
    expect(response.status).toBe(206)
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(response.headers.get('content-range')).toBe('bytes 0-3/10')
    expect(response.headers.get('content-length')).toBe('4')
    expect(await response.text()).toBe('abcd')
  })

  it('decodes a chunked body split at awkward places and rejects one over 4 MiB', async () => {
    stubStreams()
    const network = fakeNetwork()
    const promise = requestOverSocket(
      { url, headers: new Headers(), name },
      new AbortController().signal,
      network.connect,
    )
    const connection = network.connections[0]
    await connection.requestReady
    const raw = new TextEncoder().encode(
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n',
    )
    const cuts = [2, 5, 11, 17, 23, 29, 31, 37, 41, 47, 53, 59, 61, 67, 71, 79]
    let start = 0
    for (const cut of cuts) {
      if (cut >= raw.length) break
      connection.push(raw.subarray(start, cut))
      start = cut
    }
    connection.push(raw.subarray(start))
    connection.end()
    const response = await promise
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/plain')
    expect(response.headers.has('transfer-encoding')).toBe(false)
    expect(await response.text()).toBe('hello world')

    const bigNetwork = fakeNetwork()
    const bigPromise = requestOverSocket(
      { url, headers: new Headers(), name },
      new AbortController().signal,
      bigNetwork.connect,
    )
    const bigConnection = bigNetwork.connections[0]
    await bigConnection.requestReady
    const size = 4 * 1024 * 1024 + 1
    bigConnection.push('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n')
    bigConnection.push(`${size.toString(16)}\r\n${'a'.repeat(size)}\r\n0\r\n\r\n`)
    await expect(bigPromise).rejects.toThrow()
  })

  it('streams a body with no length until the connection closes', async () => {
    stubStreams()
    const network = fakeNetwork()
    const promise = requestOverSocket(
      { url, headers: new Headers(), name },
      new AbortController().signal,
      network.connect,
    )
    const connection = network.connections[0]
    await connection.requestReady
    connection.push('HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\n\r\nabc')
    const response = await promise
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('video/mp4')
    connection.push('def')
    connection.end()
    expect(await response.text()).toBe('abcdef')
  })

  it('rejects a connection closed before the head ends, a head over 64 KiB and a first line that is not HTTP', async () => {
    stubStreams()
    const run = async (chunks: string[], end: boolean) => {
      const network = fakeNetwork()
      const promise = requestOverSocket(
        { url, headers: new Headers(), name },
        new AbortController().signal,
        network.connect,
      )
      const connection = network.connections[0]
      await connection.requestReady
      for (const chunk of chunks) connection.push(chunk)
      if (end) connection.end()
      await expect(promise).rejects.toThrow()
    }
    await run(['HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\n'], true)
    await run([`HTTP/1.1 200 OK\r\nX-Fill: ${'a'.repeat(70 * 1024)}`], false)
    await run(['NOTHTTP 200 OK\r\nContent-Length: 0\r\n\r\n'], true)
  })

  it('errors in the reader when the body is cut short of its content length', async () => {
    stubStreams()
    const network = fakeNetwork()
    const promise = requestOverSocket(
      { url, headers: new Headers(), name },
      new AbortController().signal,
      network.connect,
    )
    const connection = network.connections[0]
    await connection.requestReady
    connection.push('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc')
    connection.end()
    const response = await promise
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    await expect(
      (async () => {
        for (;;) {
          const { done } = await reader.read()
          if (done) return
        }
      })(),
    ).rejects.toThrow()
  })

  it('closes the socket when aborted before it opens and when the body is cancelled', async () => {
    stubStreams()
    const network = fakeNetwork({ opened: new Promise<SocketInfo>(() => {}) })
    const controller = new AbortController()
    const promise = requestOverSocket({ url, headers: new Headers(), name }, controller.signal, network.connect)
    const connection = network.connections[0]
    controller.abort()
    await expect(promise).rejects.toThrow()
    expect(connection.closeCalls).toBeGreaterThan(0)
    expect(connection.isClosed()).toBe(true)

    const bodyNetwork = fakeNetwork()
    const bodyPromise = requestOverSocket(
      { url, headers: new Headers(), name },
      new AbortController().signal,
      bodyNetwork.connect,
    )
    const bodyConnection = bodyNetwork.connections[0]
    await bodyConnection.requestReady
    bodyConnection.push('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc')
    const response = await bodyPromise
    await response.body!.cancel()
    for (let i = 0; i < 10 && !bodyConnection.isClosed(); i++) await Promise.resolve()
    expect(bodyConnection.closeCalls).toBeGreaterThan(0)
    expect(bodyConnection.isClosed()).toBe(true)
  })
})
