import { DEFAULT_METADATA_RETRY_AFTER_SECONDS, MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import type { MetadataCloud, MusicIdMap, MusicIdMatch, MusicIdQuery } from '../ports'
import { AIRMETA_ORIGIN, fetchMetadata, type MetadataDestination } from './airmeta-transport'
import { throwIfMetadataBusy } from './metadata-cloud'

interface IdsAnswer {
  airmeta?: { song?: unknown; album?: unknown; artist?: unknown } | null
  title?: unknown
  artist?: unknown
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : null)

function toMatch(body: IdsAnswer | null): MusicIdMatch | undefined {
  if (!body || typeof body !== 'object') return undefined
  const ids = body.airmeta
  const airmeta =
    ids && typeof ids === 'object' ? { song: text(ids.song), album: text(ids.album), artist: text(ids.artist) } : null
  return { airmeta, title: text(body.title), artist: text(body.artist) }
}

export function createAirMetaMusicIds(
  cloud: Pick<MetadataCloud, 'batch'>,
  destination: MetadataDestination = AIRMETA_ORIGIN,
): MusicIdMap {
  return {
    async get(query) {
      const origin = typeof destination === 'string' ? destination : destination.origin
      const url = new URL(
        `/api/lookup/id-mappings/${query.source}/${query.type}/${encodeURIComponent(query.id)}`,
        origin,
      )
      const response = await fetchMetadata(destination, url, { signal: AbortSignal.timeout(8_000) })
      await throwIfMetadataBusy(response, url, destination)
      if (response.status === 404) {
        await response.body?.cancel()
        return null
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new MetadataPendingError(DEFAULT_METADATA_RETRY_AFTER_SECONDS)
      }
      return toMatch((await response.json()) as IdsAnswer | null) ?? null
    },
    async match(queries: MusicIdQuery[], options) {
      if (queries.length === 0) return []
      const results = await cloud.batch(
        queries.map((query) => {
          const hints = new URLSearchParams()
          if (query.title) hints.set('title', query.title)
          if (query.artist) hints.set('artist', query.artist)
          const search = hints.size > 0 ? `?${hints}` : ''
          return {
            provider: 'ids',
            path: `${query.source}/${query.type}/${encodeURIComponent(query.id)}${search}`,
          }
        }),
        options,
      )
      return results.map((result) => {
        if (result.status === 404) return null
        const pending = result.status === 202 && (result.body as { state?: unknown } | null)?.state === 'pending'
        const delay = result.retryAfterSeconds ?? DEFAULT_METADATA_RETRY_AFTER_SECONDS
        if (pending) throw new MetadataPendingError(delay)
        if (result.status === 429 || result.status === 503) throw new MetadataBusyError(delay)
        if (result.status !== 200) return undefined
        return toMatch(result.body as IdsAnswer | null)
      })
    },
  }
}
