import { z } from 'zod'
import type { MusicGenreGraph } from '../ports'
import { readsAirMeta } from './airmeta-names'
import type { components } from './airmeta-openapi'
import type { MetadataTransport } from './airmeta-transport'
import { throwIfMetadataBusy } from './metadata-cloud'

const name = z.string().trim().min(1).toLowerCase()
const snapshot = readsAirMeta<components['schemas']['MusicGenres']>()(
  z.object({
    genres: z.array(z.object({ name, parents: z.array(name), fusionOf: z.array(name) })).min(1),
  }),
)
const REFRESH_MS = 6 * 60 * 60_000
const RETRY_MS = 60_000

interface CachedGraph {
  graph: MusicGenreGraph
  etag: string | null
  refreshAt: number
}

const graphs = new Map<string, CachedGraph>()

export function resetMusicGenreGraphs() {
  graphs.clear()
}

export function createAirMetaMusicGenres(transport: MetadataTransport, now = Date.now) {
  let read: Promise<MusicGenreGraph> | undefined
  return () => (read ??= readGraph(transport, now))
}

async function readGraph({ origin, fetch }: MetadataTransport, now: () => number): Promise<MusicGenreGraph> {
  const previous = graphs.get(origin)
  if (previous && previous.refreshAt > now()) return previous.graph
  const url = new URL('/api/music/genres', origin)
  const headers = new Headers({ Accept: 'application/json' })
  if (previous?.etag) headers.set('If-None-Match', previous.etag)
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(4000) })
    if (response.status === 304 && previous?.etag) {
      previous.refreshAt = now() + REFRESH_MS
      return previous.graph
    }
    await throwIfMetadataBusy(response, url, origin)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Genre graph returned HTTP ${response.status}`)
    }
    const { genres } = snapshot.parse(await response.json())
    const graph = new Map(genres.map(({ name, parents, fusionOf }) => [name, [...parents, ...fusionOf]]))
    graphs.set(origin, { graph, etag: response.headers.get('ETag'), refreshAt: now() + REFRESH_MS })
    return graph
  } catch (error) {
    const latest = graphs.get(origin)
    console.warn(
      JSON.stringify({
        event: 'music.genres.refresh.failed',
        hasPrevious: !!latest?.graph.size,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      }),
    )
    const entry = latest ?? { graph: new Map(), etag: null, refreshAt: 0 }
    entry.refreshAt = Math.max(entry.refreshAt, now() + RETRY_MS)
    graphs.set(origin, entry)
    return entry.graph
  }
}
