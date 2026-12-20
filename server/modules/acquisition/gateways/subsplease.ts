import { z } from 'zod'
import type { IndexerSearchInput } from '../ports'
import {
  declared,
  publicIndexerGateway,
  publicRelease,
  readIndexerJson,
  releaseDate,
  supportsVideoSearch,
  torrentInfoHash,
} from './public-indexer'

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

export const subsPleaseIndexerGateway = publicIndexerGateway(searchSubsPlease, 'Kami', declared(['tv'], 'specialist'))

async function searchSubsPlease(endpoint: string, input: IndexerSearchInput) {
  if (!supportsVideoSearch(input, 'tv')) return []
  const url = new URL('/api/', endpoint)
  const title = input.query.replace(/\s+S\d{1,3}(?:E\d{1,4})?\s*$/i, '').trim()
  url.searchParams.set('f', 'search')
  url.searchParams.set('s', title)
  url.searchParams.set('tz', 'UTC')
  const data = await readIndexerJson(url, 'SubsPlease', searchResponse)
  return Object.entries(data).flatMap(([name, release]) => {
    if (!release) return []
    return release.downloads.flatMap((download) => {
      if (!download?.magnet.startsWith('magnet:?')) return []
      const params = new URLSearchParams(download.magnet.slice('magnet:?'.length))
      const topic = params.getAll('xt').find((value) => /^urn:btih:/i.test(value))
      if (!topic) return []
      const infoHash = torrentInfoHash(topic.slice('urn:btih:'.length))
      if (!infoHash) return []
      let magnetUrl = download.magnet
      const hexTopic = `urn:btih:${infoHash}`
      if (topic !== hexTopic) {
        params.delete('xt', topic)
        magnetUrl = `magnet:?xt=${hexTopic}${params.size ? `&${params}` : ''}`
      }
      const bytes = Number(params.get('xl'))
      return publicRelease({
        title: params.get('dn')?.trim() || `${name} (${download.res}p)`,
        indexer: 'SubsPlease',
        infoHash,
        magnetUrl,
        size: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null,
        publishDate: releaseDate(release.release_date),
        infoUrl: release.page ? new URL(`/shows/${release.page}/`, endpoint).toString() : null,
        categoryIds: [5070],
      })
    })
  })
}
