import { MetadataBusyError } from '@server/kernel/errors'
import { isCanonicalAirMetaId } from '@shared/media-key'
import type { CheckMusicArtwork } from '../ports'
import type { MetadataTransport } from './airmeta-transport'
import { metadataBusyError } from './metadata-cloud'

const VERSION = /^[a-f0-9]{32}$/

export function createAirMetaArtworkCheck(transport: MetadataTransport): CheckMusicArtwork {
  return async (kind, id, current) => {
    if (!isCanonicalAirMetaId(id)) throw new Error('Artwork requires a canonical AirMeta id.')
    const path = kind === 'artist' ? `artists/${id}/portrait` : `albums/${id}/cover`
    const url = new URL(`/api/music/${path}`, transport.origin)
    const prefix = `${url.href}?v=`
    const version = current?.startsWith(prefix) ? current.slice(prefix.length) : ''
    const conditional = VERSION.test(version)
    const response = await transport.fetch(url, {
      method: 'HEAD',
      headers: conditional ? { 'If-None-Match': `"${version}"` } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    })
    if ((response.status === 503 || response.status === 429) && response.headers.has('Retry-After')) {
      const retry = response.headers.get('Retry-After')!
      const seconds = /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry) - Date.now()) / 1000
      if (Number.isFinite(seconds) && seconds > 0) throw new MetadataBusyError(Math.ceil(seconds))
    }
    const busy = await metadataBusyError(response)
    if (busy) throw busy
    if (current && response.headers.get('X-Cache') === 'STALE') return { status: 'unavailable' }
    if (response.status === 304 && conditional) return { status: 'verified', url: prefix + version }
    if (response.status === 404) return { status: 'missing' }
    const tag = response.headers.get('ETag')?.match(/^"([a-f0-9]{32})"$/)?.[1]
    if (response.status !== 200 || !tag || !response.headers.get('Content-Type')?.startsWith('image/'))
      return { status: 'unavailable' }
    return { status: 'verified', url: prefix + tag }
  }
}
