import type { TorrentFull } from '@shared/types/acquisition'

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
