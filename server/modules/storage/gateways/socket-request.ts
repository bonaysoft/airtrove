export interface SocketRequestInput {
  url: string
  headers: Headers
  name: string
}

export type SocketDial = (input: SocketRequestInput, signal: AbortSignal) => Promise<Response>

export type SocketConnect = (address: SocketAddress, options?: SocketOptions) => Socket

const MAX_HEAD_BYTES = 64 * 1024
const MAX_CHUNKED_BYTES = 4 * 1024 * 1024
const encoder = new TextEncoder()

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  return new DOMException('The operation was aborted', 'AbortError')
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(first.length + second.length)
  out.set(first, 0)
  out.set(second, first.length)
  return out
}

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i
  }
  return -1
}

function requestText(url: URL, headers: Headers): string {
  const lines = [
    `GET ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.hostname.toLowerCase()}`,
    'Accept-Encoding: identity',
    'Connection: close',
  ]
  for (const [name, value] of headers) {
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'accept-encoding' || lower === 'connection') continue
    const title = lower
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('-')
    lines.push(`${title}: ${value}`)
  }
  return `${lines.join('\r\n')}\r\n\r\n`
}

function parseHead(text: string): { status: number; headers: Headers } {
  const [statusLine, ...lines] = text.split('\r\n')
  const match = /^HTTP\/1\.\d (\d{3})(?: |$)/.exec(statusLine ?? '')
  if (!match) throw new Error('Invalid response head.')
  const headers = new Headers()
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (name) headers.append(name, value)
  }
  return { status: Number(match[1]), headers }
}

function concatParts(parts: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

async function readChunkedBody(
  initial: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  aborted: Promise<never>,
): Promise<Uint8Array<ArrayBuffer>> {
  let buffer = initial
  const parts: Uint8Array[] = []
  let total = 0
  const pull = async () => {
    const { value, done } = await Promise.race([reader.read(), aborted])
    if (done) return false
    if (value?.length) buffer = concatBytes(buffer, value)
    return true
  }
  const findCrlf = () => {
    for (let i = 0; i + 1 < buffer.length; i++) {
      if (buffer[i] === 13 && buffer[i + 1] === 10) return i
    }
    return -1
  }
  for (;;) {
    let lineEnd = findCrlf()
    while (lineEnd < 0) {
      if (!(await pull())) throw new Error('The chunked body ended before a chunk size.')
      lineEnd = findCrlf()
    }
    const sizeLine = new TextDecoder('latin1').decode(buffer.subarray(0, lineEnd))
    const size = Number.parseInt(sizeLine.split(';')[0].trim(), 16)
    if (!Number.isFinite(size) || size < 0) throw new Error('Invalid chunk size.')
    buffer = buffer.subarray(lineEnd + 2)
    if (size === 0) return concatParts(parts, total)
    if (total + size > MAX_CHUNKED_BYTES) throw new Error('The chunked body is too large.')
    while (buffer.length < size + 2) {
      if (!(await pull())) throw new Error('The chunked body ended early.')
    }
    parts.push(buffer.subarray(0, size))
    total += size
    if (buffer[size] !== 13 || buffer[size + 1] !== 10) throw new Error('Invalid chunk terminator.')
    buffer = buffer.subarray(size + 2)
  }
}

export async function requestOverSocket(
  input: SocketRequestInput,
  signal: AbortSignal,
  connect?: SocketConnect,
): Promise<Response> {
  if (signal.aborted) throw abortReason(signal)
  let url: URL
  try {
    url = new URL(input.url)
  } catch (error) {
    throw new Error('Invalid request URL.', { cause: error })
  }
  const host = url.hostname.toLowerCase()
  const connectImpl = connect ?? (await import('cloudflare:sockets')).connect
  if (signal.aborted) throw abortReason(signal)
  const requestBytes = encoder.encode(requestText(url, input.headers))
  let raw: Socket | undefined
  let tls: Socket | undefined
  let closed = false
  const closeAll = () => {
    if (closed) return
    closed = true
    for (const socket of [tls, raw]) {
      if (!socket) continue
      void socket.close().catch(() => {})
    }
  }
  const onAbort = () => closeAll()
  signal.addEventListener('abort', onAbort, { once: true })
  let removeAbortReject = () => {}
  const aborted = new Promise<never>((_, reject) => {
    const rejectAbort = () => reject(abortReason(signal))
    if (signal.aborted) rejectAbort()
    else signal.addEventListener('abort', rejectAbort, { once: true })
    removeAbortReject = () => signal.removeEventListener('abort', rejectAbort)
  })
  aborted.catch(() => {})
  const finish = () => {
    removeAbortReject()
    signal.removeEventListener('abort', onAbort)
  }
  try {
    raw = connectImpl({ hostname: input.name, port: 443 }, { secureTransport: 'starttls', allowHalfOpen: false })
    raw.closed.catch(() => {})
    await Promise.race([raw.opened, aborted])
    tls = raw.startTls({ expectedServerHostname: host })
    tls.closed.catch(() => {})
    const writer = tls.writable.getWriter()
    await Promise.race([writer.write(requestBytes), aborted])
    writer.releaseLock()
    const reader = tls.readable.getReader()
    let headBuffer = new Uint8Array(0)
    let headEnd = -1
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), aborted])
      if (done) throw new Error('The socket closed before the response head.')
      if (!value?.length) continue
      headBuffer = concatBytes(headBuffer, value)
      headEnd = findHeaderEnd(headBuffer)
      if (headEnd > MAX_HEAD_BYTES) throw new Error('The response head is too large.')
      if (headEnd < 0 && headBuffer.length > MAX_HEAD_BYTES) throw new Error('The response head is too large.')
      if (headEnd >= 0) break
    }
    const { status, headers } = parseHead(new TextDecoder('latin1').decode(headBuffer.subarray(0, headEnd)))
    const initial = headBuffer.subarray(headEnd + 4)
    const lengthHeader = headers.get('content-length')?.trim() ?? ''
    const contentLength = /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null
    const chunked = /(?:^|,)\s*chunked\b/i.test(headers.get('transfer-encoding') ?? '')
    if (status === 204 || status === 304 || contentLength === 0) {
      await reader.cancel().catch(() => {})
      closeAll()
      finish()
      return new Response(null, { status, headers })
    }
    if (chunked) {
      const body = await readChunkedBody(initial, reader, aborted)
      await reader.cancel().catch(() => {})
      closeAll()
      finish()
      headers.delete('transfer-encoding')
      return new Response(body, { status, headers })
    }
    if (contentLength !== null) {
      if (initial.length > contentLength) throw new Error('The response body is longer than its content length.')
      const fixed = new FixedLengthStream(contentLength)
      const bodyWriter = fixed.writable.getWriter()
      if (initial.length > 0) void bodyWriter.write(initial).catch(() => {})
      if (initial.length === contentLength) {
        void bodyWriter.close().catch(() => {})
        bodyWriter.releaseLock()
        await reader.cancel().catch(() => {})
        closeAll()
        finish()
        return new Response(fixed.readable, { status, headers })
      }
      bodyWriter.releaseLock()
      reader.releaseLock()
      const pipe = tls.readable.pipeTo(fixed.writable, { signal })
      pipe
        .catch(() => {})
        .finally(() => {
          finish()
          closeAll()
        })
      return new Response(fixed.readable, { status, headers })
    }
    const identity = new IdentityTransformStream()
    const bodyWriter = identity.writable.getWriter()
    if (initial.length > 0) void bodyWriter.write(initial).catch(() => {})
    bodyWriter.releaseLock()
    reader.releaseLock()
    const pipe = tls.readable.pipeTo(identity.writable, { signal })
    pipe
      .catch(() => {})
      .finally(() => {
        finish()
        closeAll()
      })
    return new Response(identity.readable, { status, headers })
  } catch (error) {
    closeAll()
    finish()
    throw error
  }
}
