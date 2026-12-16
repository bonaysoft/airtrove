import type { DownloadSourceContentGateway, DownloadSourceFile } from '../ports'
import { LocalDownloadUnavailableError } from '../usecases/local-downloads'

const maximumTorrentBytes = 10 * 1024 * 1024

export const downloadSourceContentGateway: DownloadSourceContentGateway = {
  async torrent(uri) {
    try {
      const response = await follow(uri, AbortSignal.timeout(30_000))
      if (!response.body) throw new Error('Torrent source returned no body.')
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          length += value.byteLength
          if (length > maximumTorrentBytes) throw new Error('Torrent file is too large.')
          chunks.push(value)
        }
      } finally {
        await reader.cancel()
      }
      const bytes = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
      if (bytes[0] !== 100 || bytes[length - 1] !== 101) throw new Error('Invalid torrent file.')
      return bytes
    } catch (cause) {
      throw new LocalDownloadUnavailableError('The torrent file could not be downloaded.', { cause })
    }
  },

  async file(uri): Promise<DownloadSourceFile> {
    try {
      const response = await follow(uri)
      if (!response.body) throw new Error('The file source returned no body.')
      const length = Number(response.headers.get('content-length'))
      return {
        body: response.body,
        contentType: response.headers.get('content-type'),
        contentLength: Number.isSafeInteger(length) && length > 0 ? length : null,
        filename: dispositionFilename(response.headers.get('content-disposition')),
      }
    } catch (cause) {
      throw new LocalDownloadUnavailableError('The file could not be downloaded.', { cause })
    }
  },
}

async function follow(uri: string, signal?: AbortSignal): Promise<Response> {
  let current = new URL(uri)
  for (let hop = 0; hop < 5; hop += 1) {
    if (!['http:', 'https:'].includes(current.protocol)) throw new Error('Unsupported source protocol.')
    const response = await fetch(current, { redirect: 'manual', ...(signal ? { signal } : {}) })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location) throw new Error('Missing source redirect.')
      current = new URL(location, current)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`The source returned HTTP ${response.status}.`)
    }
    return response
  }
  throw new Error('Too many source redirects.')
}

function dispositionFilename(value: string | null): string | null {
  if (!value) return null
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)?.[1]
  if (extended) {
    try {
      return decodeURIComponent(extended.trim())
    } catch {
      return null
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/i.exec(value)?.[1]?.trim() || null
}
