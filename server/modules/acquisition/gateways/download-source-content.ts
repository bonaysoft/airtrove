import type { DownloadSourceContentGateway, DownloadSourceFile } from '../ports'
import { LocalDownloadUnavailableError } from '../usecases/local-downloads'
import { resolveProwlarrProxyDownloadUrl } from './download-source'
import { readTorrentBytes } from './torrent-metainfo'

export const downloadSourceContentGateway: DownloadSourceContentGateway = {
  resolveTorrentLink(uri) {
    return resolveProwlarrProxyDownloadUrl(uri, true)
  },

  async torrent(uri) {
    try {
      return await readTorrentBytes(await follow(uri, AbortSignal.timeout(30_000)))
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
