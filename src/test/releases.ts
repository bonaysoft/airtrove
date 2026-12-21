import type { ReleaseSearchAsked, ReleaseSearchEvent } from '@shared/fulfilment-rules'
import type { ReleaseFull, TorrentFull } from '@shared/types/acquisition'

export function fileRelease(title: string, overrides: Partial<TorrentFull> = {}): TorrentFull {
  return {
    id: `torrent:${title}`,
    title,
    size: 30_000_000,
    publishDate: null,
    quality: {
      resolution: 'other',
      source: 'unknown',
      codec: null,
      hdr: null,
      audio: null,
      tier: 'unknown',
      warnings: [],
    },
    availability: { tier: 'direct' },
    links: { self: `/api/torrents/torrent:${encodeURIComponent(title)}` },
    indexer: 'AirIndex',
    downloadTarget: 'music',
    fileName: null,
    seeders: null,
    leechers: null,
    files: 1,
    sourceType: 'http',
    infoUrl: null,
    categories: [],
    categoryIds: [3000],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    resourceRef: 'torrent-ref:v1:song',
    resourceRefExpiresAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/** [spec: indexing/search/manual-streamed] */
export function streamedSearch(
  items: ReleaseFull[],
  extra: { failedSources?: string[]; search?: ReleaseSearchAsked } = {},
): Response {
  const lines: ReleaseSearchEvent[] = [
    { type: 'progress', items: [], failedSources: [], completed: 0, total: 1 },
    { type: 'progress', items, failedSources: extra.failedSources ?? [], completed: 1, total: 1 },
    {
      type: 'done',
      ...(extra.search ? { search: extra.search } : {}),
      snapshotId: '01a27b62-3357-7afc-a8f4-40381b5ded59',
      expiresAt: '2026-12-31T00:00:00.000Z',
    },
  ]
  return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), {
    headers: { 'content-type': 'application/x-ndjson' },
  })
}
