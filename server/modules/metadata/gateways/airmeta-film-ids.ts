import { MetadataBusyError, ResourceUpstreamError } from '@server/kernel/errors'
import type { FilmIdMap, MetadataCloud, TmdbTitleRef } from '../ports'

interface IdsAnswer {
  tmdb?: { kind?: unknown; id?: unknown } | null
}

function toTitle(body: IdsAnswer | null): TmdbTitleRef | null | undefined {
  if (!body || typeof body !== 'object') return undefined
  const tmdb = body.tmdb
  if (tmdb === null) return null
  if (!tmdb || (tmdb.kind !== 'movie' && tmdb.kind !== 'tv') || typeof tmdb.id !== 'number') return undefined
  return { kind: tmdb.kind, tmdbId: tmdb.id }
}

const MATCH_TIMEOUT_MS = 30_000

/** [spec: imports/pending-matches] [spec: imports/match-answered-in-part] [spec: imports/match-source-away] */
export function createAirMetaFilmIds(cloud: Pick<MetadataCloud, 'batch'>): FilmIdMap {
  return {
    async match(queries, options) {
      if (queries.length === 0) return []
      const results = await cloud.batch(
        queries.map((query) => ({ provider: 'ids', path: `${query.source}/film/${encodeURIComponent(query.id)}` })),
        { timeoutMs: MATCH_TIMEOUT_MS, ...options },
      )
      const busy = results.filter((result) => result.status === 429)
      if (busy.length > 0) {
        throw new MetadataBusyError(Math.max(...busy.map((result) => result.retryAfterSeconds ?? 60)))
      }
      if (results.every((result) => result.unanswered)) {
        throw new ResourceUpstreamError(`AirMeta could not be reached to match films (${results[0]?.status}).`)
      }
      const failed = results.find(
        (result) => !result.unanswered && result.status !== 200 && result.status !== 503 && result.status !== 202,
      )
      if (failed) throw new ResourceUpstreamError(`AirMeta could not match a film (${failed.status}).`)
      return results.map((result) => (result.status === 200 ? toTitle(result.body as IdsAnswer | null) : undefined))
    },
  }
}
