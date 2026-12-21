import { z } from 'zod'
import type { AnynabReleaseInput } from '../anynab-mapping'
import type { BuiltInAddon } from '../built-in-addon'
import { readSiteJson, releaseDate, torrentInfoHash } from './public-site'

const releaseSchema = z.object({
  release_date: z.string().optional(),
  page: z
    .string()
    .regex(/^[\w-]+$/)
    .optional()
    .catch(undefined),
  downloads: z.array(
    z
      .object({ magnet: z.string(), res: z.string().regex(/^\d+$/) })
      .nullable()
      .catch(null),
  ),
})

const searchResponse = z.union([
  z.record(z.string(), releaseSchema.nullable().catch(null)).refine((items) => {
    const entries = Object.values(items)
    return entries.length === 0 || entries.some(Boolean)
  }),
  z.tuple([]),
])

export const subsPleaseAddon: BuiltInAddon = {
  manifest: {
    id: 'dev.airtrove.subsplease',
    name: 'SubsPlease',
    description: 'Anime episodes from SubsPlease',
    protocols: ['torrent'],
    searches: { tv: ['q'] },
    reach: 'specialist',
  },
  probe: { kind: 'tv', q: 'Kami' },

  async search(endpoint, params) {
    const url = new URL('/api/', endpoint)
    const title = (params.get('q') ?? '').replace(/\s+S\d{1,3}(?:E\d{1,4})?\s*$/i, '').trim()
    url.searchParams.set('f', 'search')
    url.searchParams.set('s', title)
    url.searchParams.set('tz', 'UTC')
    const data = await readSiteJson(url, 'SubsPlease', searchResponse)
    const items = Object.entries(data).flatMap(([name, release]): AnynabReleaseInput[] => {
      if (!release) return []
      return release.downloads.flatMap((download) => {
        if (!download?.magnet.startsWith('magnet:?')) return []
        const magnet = new URLSearchParams(download.magnet.slice('magnet:?'.length))
        const topic = magnet.getAll('xt').find((value) => /^urn:btih:/i.test(value))
        if (!topic) return []
        const infoHash = torrentInfoHash(topic.slice('urn:btih:'.length))
        if (!infoHash) return []
        let magnetUri = download.magnet
        const hexTopic = `urn:btih:${infoHash}`
        if (topic !== hexTopic) {
          magnet.delete('xt', topic)
          magnetUri = `magnet:?xt=${hexTopic}${magnet.size ? `&${magnet}` : ''}`
        }
        const bytes = Number(magnet.get('xl'))
        return [
          {
            id: infoHash,
            protocol: 'torrent',
            title: magnet.get('dn')?.trim() || `${name} (${download.res}p)`,
            kind: 'tv',
            size: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null,
            publishedAt: releaseDate(release.release_date),
            source: { name: 'SubsPlease' },
            infoUrl: release.page ? new URL(`/shows/${release.page}/`, endpoint).toString() : undefined,
            torrent: { magnetUri, infoHash },
          },
        ]
      })
    })
    return { items }
  },
}
