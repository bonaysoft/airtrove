import { INDEXER_SERVED_KINDS } from '@shared/types/acquisition'
import { z } from 'zod'
import type { AnynabReleaseInput } from '../anynab-mapping'
import type { BuiltInAddon } from '../built-in-addon'
import { count, readSiteJson, releaseDate, servedKindOf, torrentInfoHash, torrentMagnet } from './public-site'

const searchResponse = z.object({
  torrents: z.array(
    z
      .object({
        name: z.string().trim().min(1),
        infohash: z.string(),
        size_bytes: z.number().nonnegative().nullish(),
        seeders: z.number().nonnegative().nullish(),
        leechers: z.number().nonnegative().nullish(),
        created_unix: z.number().nonnegative().optional(),
      })
      .nullable()
      .catch(null),
  ),
})

export const torrentsCsvAddon: BuiltInAddon = {
  manifest: {
    id: 'dev.airtrove.torrentscsv',
    name: 'TorrentsCSV',
    description: 'Every kind of media from the Torrents-CSV public index',
    protocols: ['torrent'],
    searches: Object.fromEntries(INDEXER_SERVED_KINDS.map((kind) => [kind, ['q']])),
    reach: 'public',
  },
  probe: { q: 'ubuntu' },

  async search(endpoint, params) {
    const url = new URL('/service/search', endpoint)
    url.searchParams.set('q', params.get('q') ?? '')
    url.searchParams.set('size', '50')
    const kind = servedKindOf(params)
    const data = await readSiteJson(url, 'TorrentsCSV', searchResponse)
    const items = data.torrents.flatMap((release): AnynabReleaseInput[] => {
      if (!release) return []
      const infoHash = torrentInfoHash(release.infohash)
      if (!infoHash) return []
      return [
        {
          id: infoHash,
          protocol: 'torrent',
          title: release.name,
          kind,
          size: release.size_bytes ?? null,
          publishedAt: releaseDate(release.created_unix === undefined ? undefined : release.created_unix * 1000),
          source: { name: 'TorrentsCSV' },
          torrent: {
            magnetUri: torrentMagnet(infoHash, release.name),
            infoHash,
            seeders: count(release.seeders),
            leechers: count(release.leechers),
          },
        },
      ]
    })
    return { items }
  },
}
