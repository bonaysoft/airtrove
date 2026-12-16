export async function fetchNeteaseCoverBytes(
  value: string,
  options: { dimensions: readonly number[]; maxBytes: number; signal?: AbortSignal },
): Promise<Uint8Array> {
  for (const dimension of options.dimensions) {
    const response = await fetchNeteaseCover(resizeNeteaseCoverUrl(value, dimension), options.signal)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Music cover returned HTTP ${response.status}.`)
    }

    const declaredLength = parseContentLength(response.headers.get('content-length'))
    if (declaredLength !== null && declaredLength > options.maxBytes) {
      await response.body?.cancel()
      continue
    }

    const bytes = await readResponseBytes(response, options.maxBytes)
    if (bytes) return bytes
  }

  throw new Error(`Netease cover exceeds ${options.maxBytes} bytes at every supported size.`)
}

export function isNeteaseCoverUrl(value: string): boolean {
  try {
    normalizeNeteaseCoverUrl(value)
    return true
  } catch {
    return false
  }
}

const MAX_NETEASE_COVER_REDIRECTS = 3

async function fetchNeteaseCover(initialUrl: URL, signal: AbortSignal | undefined): Promise<Response> {
  let url = initialUrl
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetch(url, {
      headers: {
        Referer: 'https://music.163.com/',
        'User-Agent': 'Mozilla/5.0 Airtrove/0.0.1',
      },
      redirect: 'manual',
      signal,
    })
    if (response.status < 300 || response.status >= 400) return response

    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw new Error(`Music cover redirect returned HTTP ${response.status} without a location.`)
    if (redirects >= MAX_NETEASE_COVER_REDIRECTS) {
      throw new Error(`Music cover exceeded ${MAX_NETEASE_COVER_REDIRECTS} redirects.`)
    }
    url = normalizeNeteaseCoverUrl(new URL(location, url).toString())
  }
}

function resizeNeteaseCoverUrl(value: string, dimension: number): URL {
  const url = normalizeNeteaseCoverUrl(value)
  url.searchParams.set('param', `${dimension}y${dimension}`)
  return url
}

function normalizeNeteaseCoverUrl(value: string): URL {
  const url = new URL(value)
  const hostname = url.hostname.toLowerCase()
  const trustedHost =
    hostname === 'music.126.net' ||
    hostname.endsWith('.music.126.net') ||
    hostname === 'music.163.com' ||
    hostname.endsWith('.music.163.com')
  if (!trustedHost || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('Netease returned an untrusted cover URL.')
  }
  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new Error('Netease returned an untrusted cover URL.')
  }
  url.protocol = 'https:'
  url.port = ''
  url.username = ''
  url.password = ''
  return url
}

export async function readResponseBytes(response: Response, limit: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0

  while (true) {
    const next = await reader.read()
    if (next.done) return concatBytes(chunks, length)
    length += next.value.byteLength
    if (length > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(next.value)
  }
}

function concatBytes(chunks: Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null
  const length = Number(value)
  return Number.isSafeInteger(length) && length >= 0 ? length : null
}
