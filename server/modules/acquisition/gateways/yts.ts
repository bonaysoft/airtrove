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
  torrentMagnet,
} from './public-indexer'

const releaseSchema = z.object({
  hash: z.string(),
  quality: z.string(),
  type: z.string().optional(),
  video_codec: z.string().optional(),
  size_bytes: z.number().nonnegative().nullish(),
  seeds: z.number().nonnegative().nullish(),
  peers: z.number().nonnegative().nullish(),
  date_uploaded_unix: z.number().nonnegative().optional(),
  url: z.httpUrl().optional().catch(undefined),
})

const movieSchema = z.object({
  title: z.string().trim().min(1),
  year: z.number().int(),
  imdb_code: z.string().optional(),
  url: z.httpUrl().optional().catch(undefined),
  torrents: z.array(releaseSchema.nullable().catch(null)).nullish(),
})

const searchResponse = z.object({
  status: z.literal('ok'),
  data: z.object({ movies: z.array(movieSchema.nullable().catch(null)).nullish() }),
})

export const ytsIndexerGateway = publicIndexerGateway(searchYts, 'tt1160419', declared(['movie'], 'specialist'))

async function searchYts(endpoint: string, input: IndexerSearchInput) {
  if (!supportsVideoSearch(input, 'movie')) return []
  const url = new URL('/api/v2/list_movies.json', endpoint)
  const query = input.query.trim()
  const term = input.year && query.endsWith(` ${input.year}`) ? query.slice(0, -input.year.length - 1) : query
  url.searchParams.set('query_term', input.imdbId || term)
  url.searchParams.set('limit', '50')

  const { data } = await readIndexerJson(url, 'YTS', searchResponse)
  return (data.movies ?? []).flatMap((movie) => {
    if (!movie) return []
    const imdb = /^tt(\d+)$/i.exec(movie.imdb_code ?? '')
    return (movie.torrents ?? []).flatMap((release) => {
      if (!release) return []
      const infoHash = torrentInfoHash(release.hash)
      if (!infoHash) return []
      const source = release.type === 'web' ? 'WEBRip' : release.type === 'bluray' ? 'BluRay' : release.type
      const title = [movie.title, movie.year, release.quality, source, release.video_codec, 'YTS']
        .filter(Boolean)
        .join(' ')
      return publicRelease({
        title,
        indexer: 'YTS',
        infoHash,
        magnetUrl: torrentMagnet(infoHash, title),
        size: release.size_bytes ?? null,
        seeders: release.seeds ?? null,
        leechers: release.peers ?? null,
        publishDate: releaseDate(
          release.date_uploaded_unix === undefined ? undefined : release.date_uploaded_unix * 1000,
        ),
        downloadUrl: release.url ?? null,
        infoUrl: movie.url ?? null,
        categoryIds: [release.quality === '2160p' ? 2045 : 2040],
        imdbId: imdb ? Number(imdb[1]) : null,
      })
    })
  })
}
