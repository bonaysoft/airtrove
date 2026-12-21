import { INDEXER_SERVED_KINDS, type IndexerServedKind } from '@shared/types/acquisition'
import { z } from 'zod'
import type { AnynabReleaseInput } from '../anynab-mapping'
import type { BuiltInAddon } from '../built-in-addon'
import { count, readSiteJson, servedKindOf, torrentMagnet, webLink } from './public-site'

const SEARCH_SIZE = 50
const CATEGORIES: Record<IndexerServedKind, number> = {
  movie: 3000000,
  tv: 2000000,
  album: 1000000,
  song: 1000000,
  ebook: 9000000,
  audiobook: 1002000,
}

const hitSchema = z
  .object({
    id: z.string().optional().catch(undefined),
    title: z.string().optional().catch(undefined),
    hash: z.string().optional().catch(undefined),
    infoHash: z.string().optional().catch(undefined),
    magnetUrl: z.string().nullish().catch(undefined),
    link: z.string().nullish().catch(undefined),
    details: z.string().nullish().catch(undefined),
    bytes: z.number().optional().catch(undefined),
    seeders: z.number().optional().catch(undefined),
    peers: z.number().optional().catch(undefined),
    date: z.string().nullish().catch(undefined),
    tracker: z.string().nullish().catch(undefined),
    cachedOrigin: z.string().nullish().catch(undefined),
    categoryId: z.array(z.unknown()).nullish().catch(undefined),
  })
  .nullable()
  .catch(null)
type Hit = NonNullable<z.infer<typeof hitSchema>>

const searchResponse = z.object({ hits: z.array(hitSchema) })

export const knabenAddon: BuiltInAddon = {
  manifest: {
    id: 'dev.airtrove.knaben',
    name: 'Knaben',
    description: 'Every kind of media from the Knaben torrent search',
    protocols: ['torrent'],
    searches: Object.fromEntries(INDEXER_SERVED_KINDS.map((kind) => [kind, ['q']])),
    reach: 'public',
  },
  probe: { q: 'ubuntu' },

  async search(endpoint, params) {
    const kind = servedKindOf(params)
    const body: Record<string, unknown> = {
      query: params.get('q') ?? '',
      search_field: 'title',
      order_by: 'seeders',
      order_direction: 'desc',
      size: SEARCH_SIZE,
      hide_unsafe: true,
      hide_xxx: true,
      ...(kind ? { categories: [CATEGORIES[kind]] } : {}),
    }
    const data = await readSiteJson(endpoint, 'Knaben', searchResponse, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { items: data.hits.flatMap((hit) => (hit ? [toRelease(hit, kind)] : [])) }
  },
}

function toRelease(hit: Hit, kind: IndexerServedKind | undefined): AnynabReleaseInput {
  const title = hit.title?.trim() || 'Untitled release'
  const infoHash = hit.hash?.trim().toLowerCase() || hit.infoHash?.trim().toLowerCase() || undefined
  const magnetUri = hit.magnetUrl?.startsWith('magnet:')
    ? hit.magnetUrl
    : infoHash
      ? torrentMagnet(infoHash, title)
      : undefined
  const torrentUrl = webLink(hit.link)
  const tracker = hit.tracker?.trim() || hit.cachedOrigin?.trim()
  return {
    id: hit.id || infoHash || magnetUri || torrentUrl || crypto.randomUUID(),
    protocol: 'torrent',
    title,
    kind: kind ?? kindOf(hit.categoryId),
    size: typeof hit.bytes === 'number' && Number.isFinite(hit.bytes) && hit.bytes >= 0 ? hit.bytes : null,
    publishedAt: hit.date || null,
    source: { name: tracker ? `Knaben (${tracker})` : 'Knaben' },
    infoUrl: webLink(hit.details),
    torrent: { magnetUri, torrentUrl, infoHash, seeders: count(hit.seeders), leechers: count(hit.peers) },
  }
}

function kindOf(categories: unknown[] | null | undefined): IndexerServedKind | undefined {
  for (const category of categories ?? []) {
    if (typeof category !== 'number') continue
    if (category >= 1002000 && category < 1003000) return 'audiobook'
    if (category >= 1000000 && category < 2000000) return 'album'
    if (category >= 2000000 && category < 3000000) return 'tv'
    if (category >= 3000000 && category < 4000000) return 'movie'
    if (category >= 9000000 && category < 10000000) return 'ebook'
  }
  return undefined
}
