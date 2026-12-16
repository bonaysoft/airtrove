import type { MusicProxy } from '../../domain/music-proxy'

export type MusicFetch = (url: string, init: RequestInit) => Promise<Response>
export type SocketConnect = (address: { hostname: string; port: number }, options: SocketOptions) => Socket

export class MusicProxyError extends Error {}

const MAX_HEAD_BYTES = 64 * 1024
const MAX_BODY_BYTES = 16 * 1024 * 1024
type Bytes = Uint8Array<ArrayBuffer>

const CRLF = Uint8Array.of(13, 10)
const BLANK_LINE = Uint8Array.of(13, 10, 13, 10)

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const directFetch: MusicFetch = (url, init) => fetch(url, init)

async function workerSockets(): Promise<SocketConnect> {
  return (await import('cloudflare:sockets')).connect
}

export function proxyFetch(proxy: MusicProxy, loadConnect: () => Promise<SocketConnect> = workerSockets): MusicFetch {
  return async (input, init) => {
    const url = new URL(input)
    if (url.protocol !== 'https:') throw new MusicProxyError('Only HTTPS requests go through the proxy.')
    const body = init.body ?? ''
    if (typeof body !== 'string') throw new MusicProxyError('The proxy sends text bodies only.')
    const signal = init.signal ?? undefined
    signal?.throwIfAborted()
    const connect = await loadConnect()
    let socket = connect(
      { hostname: proxy.hostname, port: proxy.port },
      { secureTransport: 'starttls', allowHalfOpen: false },
    )
    let abort: () => void = () => undefined
    const aborted = new Promise<never>((_, reject) => {
      abort = () => {
        reject(signal?.reason)
        socket.close().catch(() => undefined)
      }
      signal?.addEventListener('abort', abort, { once: true })
    })
    const exchange = async () => {
      await openTunnel(socket, proxy, url.hostname, Number(url.port || 443))
      socket = socket.startTls({ expectedServerHostname: url.hostname })
      return send(socket, url, init, body)
    }
    try {
      return await Promise.race([exchange(), aborted])
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (error instanceof MusicProxyError) throw error
      throw new MusicProxyError(`The proxy connection failed: ${error instanceof Error ? error.message : error}`)
    } finally {
      signal?.removeEventListener('abort', abort)
      await socket.close().catch(() => undefined)
    }
  }
}

async function openTunnel(socket: Socket, proxy: MusicProxy, hostname: string, port: number): Promise<void> {
  const writer = socket.writable.getWriter()
  const reader = new ByteReader(socket.readable.getReader())
  try {
    if (proxy.protocol === 'socks5') await socksConnect(writer, reader, proxy, hostname, port)
    else await httpConnect(writer, reader, proxy, hostname, port)
    if (reader.pending) throw new MusicProxyError('The proxy sent data before the connection was secured.')
  } finally {
    writer.releaseLock()
    reader.release()
  }
}

async function socksConnect(
  writer: WritableStreamDefaultWriter,
  reader: ByteReader,
  proxy: MusicProxy,
  hostname: string,
  port: number,
): Promise<void> {
  const method = proxy.username || proxy.password ? 2 : 0
  await writer.write(Uint8Array.of(5, 1, method))
  const [version, chosen] = await reader.exactly(2)
  if (version !== 5) throw new MusicProxyError('The proxy does not speak SOCKS5.')
  if (chosen !== method) throw new MusicProxyError('The SOCKS5 proxy refused the sign-in method.')
  if (method === 2) {
    const username = encoder.encode(proxy.username)
    const password = encoder.encode(proxy.password)
    if (username.length > 255 || password.length > 255) throw new MusicProxyError('The proxy credentials are too long.')
    await writer.write(Uint8Array.of(1, username.length, ...username, password.length, ...password))
    const [, status] = await reader.exactly(2)
    if (status !== 0) throw new MusicProxyError('The proxy refused the user name or password.')
  }
  const host = encoder.encode(hostname)
  await writer.write(Uint8Array.of(5, 1, 0, 3, host.length, ...host, port >> 8, port & 255))
  const [, reply, , addressType] = await reader.exactly(4)
  if (reply !== 0) throw new MusicProxyError(`The proxy could not reach ${hostname} (SOCKS5 reply ${reply}).`)
  const addressLength =
    addressType === 1 ? 4 : addressType === 4 ? 16 : addressType === 3 ? ((await reader.exactly(1))[0] ?? 0) : -1
  if (addressLength < 0) throw new MusicProxyError('The SOCKS5 proxy answered with an unknown address.')
  await reader.exactly(addressLength + 2)
}

async function httpConnect(
  writer: WritableStreamDefaultWriter,
  reader: ByteReader,
  proxy: MusicProxy,
  hostname: string,
  port: number,
): Promise<void> {
  const authority = `${hostname.includes(':') ? `[${hostname}]` : hostname}:${port}`
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
  if (proxy.username || proxy.password) {
    const pair = encoder.encode(`${proxy.username}:${proxy.password}`)
    lines.push(`Proxy-Authorization: Basic ${btoa(String.fromCharCode(...pair))}`)
  }
  await writer.write(encoder.encode(`${lines.join('\r\n')}\r\n\r\n`))
  const status = readStatus(decoder.decode(await reader.until(BLANK_LINE, MAX_HEAD_BYTES)))
  if (status === 407) throw new MusicProxyError('The proxy refused the user name or password.')
  if (status < 200 || status > 299) throw new MusicProxyError(`The proxy could not reach ${hostname} (HTTP ${status}).`)
}

async function send(socket: Socket, url: URL, init: RequestInit, body: string): Promise<Response> {
  const method = init.method ?? 'GET'
  const payload = encoder.encode(body)
  const headers = new Headers(init.headers)
  headers.set('Host', url.host)
  headers.set('Connection', 'close')
  headers.set('Accept-Encoding', 'identity')
  if (method !== 'GET' && method !== 'HEAD') headers.set('Content-Length', String(payload.length))
  let head = `${method} ${url.pathname}${url.search} HTTP/1.1\r\n`
  headers.forEach((value, name) => {
    head += `${name}: ${value}\r\n`
  })
  const writer = socket.writable.getWriter()
  await writer.write(concat(encoder.encode(`${head}\r\n`), payload))
  writer.releaseLock()
  const reader = new ByteReader(socket.readable.getReader())
  try {
    return await readResponse(reader, method)
  } finally {
    reader.release()
  }
}

async function readResponse(reader: ByteReader, method: string): Promise<Response> {
  const [statusLine = '', ...fields] = decoder.decode(await reader.until(BLANK_LINE, MAX_HEAD_BYTES)).split('\r\n')
  const status = readStatus(statusLine)
  if (status < 200 || status > 599) throw new MusicProxyError(`The server answered with HTTP ${status}.`)
  const headers = new Headers()
  for (const field of fields) {
    const separator = field.indexOf(':')
    if (separator > 0) headers.append(field.slice(0, separator).trim(), field.slice(separator + 1).trim())
  }
  if (method === 'HEAD' || status === 204 || status === 304) return new Response(null, { status, headers })
  let body: Bytes
  if (headers.get('Transfer-Encoding')?.toLowerCase().includes('chunked')) body = await readChunks(reader)
  else if (headers.has('Content-Length')) body = await reader.exactly(contentLength(headers.get('Content-Length')))
  else body = await reader.rest(MAX_BODY_BYTES)
  headers.delete('Transfer-Encoding')
  headers.set('Content-Length', String(body.length))
  return new Response(decoded(body, headers), { status, headers })
}

function decoded(body: Bytes, headers: Headers): BodyInit {
  const encoding = headers.get('Content-Encoding')?.toLowerCase() ?? 'identity'
  if (encoding === 'identity') return body
  if (encoding !== 'gzip' && encoding !== 'deflate') throw new MusicProxyError(`The server sent ${encoding} content.`)
  headers.delete('Content-Encoding')
  headers.delete('Content-Length')
  return new Blob([body]).stream().pipeThrough(new DecompressionStream(encoding))
}

async function readChunks(reader: ByteReader): Promise<Bytes> {
  const chunks: Bytes[] = []
  let total = 0
  while (true) {
    const size = Number.parseInt(decoder.decode(await reader.until(CRLF, 1024)).split(';')[0] ?? '', 16)
    if (!Number.isInteger(size) || size < 0) throw new MusicProxyError('The server sent a malformed chunk.')
    if (size === 0) break
    total += size
    if (total > MAX_BODY_BYTES) throw new MusicProxyError('The server sent too much data.')
    chunks.push(await reader.exactly(size))
    await reader.exactly(CRLF.length)
  }
  let trailer = await reader.until(CRLF, MAX_HEAD_BYTES)
  while (trailer.length > 0) trailer = await reader.until(CRLF, MAX_HEAD_BYTES)
  return concat(...chunks)
}

function contentLength(value: string | null): number {
  const length = Number(value)
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_BODY_BYTES) {
    throw new MusicProxyError('The server sent an unusable Content-Length.')
  }
  return length
}

function readStatus(line: string): number {
  const status = line.match(/^HTTP\/1\.[01] (\d{3})/)?.[1]
  if (!status) throw new MusicProxyError('The proxy answered with something other than HTTP.')
  return Number(status)
}

function concat(...parts: Bytes[]): Bytes {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}

class ByteReader {
  private buffer: Bytes = new Uint8Array(0)

  constructor(private readonly reader: ReadableStreamDefaultReader<Bytes>) {}

  get pending(): number {
    return this.buffer.length
  }

  async exactly(length: number): Promise<Bytes> {
    while (this.buffer.length < length) {
      if (!(await this.fill())) throw new MusicProxyError('The connection closed early.')
    }
    return this.take(length)
  }

  async until(delimiter: Bytes, limit: number): Promise<Bytes> {
    let searched = 0
    while (true) {
      const index = indexOf(this.buffer, delimiter, searched)
      if (index >= 0) {
        const found = this.take(index)
        this.take(delimiter.length)
        return found
      }
      if (this.buffer.length > limit) throw new MusicProxyError('The server sent an oversized header.')
      searched = Math.max(0, this.buffer.length - delimiter.length + 1)
      if (!(await this.fill())) throw new MusicProxyError('The connection closed early.')
    }
  }

  async rest(limit: number): Promise<Bytes> {
    while (await this.fill()) {
      if (this.buffer.length > limit) throw new MusicProxyError('The server sent too much data.')
    }
    return this.take(this.buffer.length)
  }

  release(): void {
    this.reader.releaseLock()
  }

  private async fill(): Promise<boolean> {
    const { value, done } = await this.reader.read()
    if (done) return false
    this.buffer = concat(this.buffer, value)
    return true
  }

  private take(length: number): Bytes {
    const taken = this.buffer.slice(0, length)
    this.buffer = this.buffer.slice(length)
    return taken
  }
}

function indexOf(haystack: Bytes, needle: Bytes, from: number): number {
  outer: for (let index = from; index <= haystack.length - needle.length; index++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[index + offset] !== needle[offset]) continue outer
    }
    return index
  }
  return -1
}
