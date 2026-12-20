import { z } from 'zod'
import type { IndexerSearchInput } from '../ports'
import {
  declared,
  EVERY_KIND,
  publicIndexerGateway,
  publicRelease,
  readIndexerJson,
  releaseDate,
  torrentInfoHash,
  torrentMagnet,
} from './public-indexer'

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

export const torrentsCsvIndexerGateway = publicIndexerGateway(
  searchTorrentsCsv,
  'ubuntu',
  declared(EVERY_KIND, 'public'),
)

async function searchTorrentsCsv(endpoint: string, input: IndexerSearchInput) {
  const url = new URL('/service/search', endpoint)
  url.searchParams.set('q', input.query)
  url.searchParams.set('size', '50')
  const data = await readIndexerJson(url, 'TorrentsCSV', searchResponse)
  return data.torrents.flatMap((release) => {
    if (!release) return []
    const infoHash = torrentInfoHash(release.infohash)
    if (!infoHash) return []
    return publicRelease({
      title: release.name,
      indexer: 'TorrentsCSV',
      infoHash,
      magnetUrl: torrentMagnet(infoHash, release.name),
      size: release.size_bytes ?? null,
      seeders: release.seeders ?? null,
      leechers: release.leechers ?? null,
      publishDate: releaseDate(release.created_unix === undefined ? undefined : release.created_unix * 1000),
    })
  })
}
