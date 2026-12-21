import { z } from 'zod'
import type { AnynabReleaseInput } from '../anynab-mapping'
import type { BuiltInAddon } from '../built-in-addon'
import { count, readSiteJson, releaseDate, torrentInfoHash, torrentMagnet, webLink } from './public-site'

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

export const ytsAddon: BuiltInAddon = {
  manifest: {
    id: 'dev.airtrove.yts',
    name: 'YTS',
    description: 'Films from YTS',
    protocols: ['torrent'],
    searches: { movie: ['q', 'imdbId', 'year'] },
    reach: 'specialist',
  },
  probe: { kind: 'movie', imdbId: 'tt1160419' },

  async search(endpoint, params) {
    const url = new URL('/api/v2/list_movies.json', endpoint)
    const query = (params.get('q') ?? '').trim()
    const year = params.get('year')
    const term = year && query.endsWith(` ${year}`) ? query.slice(0, -year.length - 1) : query
    url.searchParams.set('query_term', params.get('imdbId') || term)
    url.searchParams.set('limit', '50')

    const { data } = await readSiteJson(url, 'YTS', searchResponse)
    const items = (data.movies ?? []).flatMap((movie): AnynabReleaseInput[] => {
      if (!movie) return []
      const imdbId = /^tt\d+$/i.test(movie.imdb_code ?? '') ? movie.imdb_code : undefined
      return (movie.torrents ?? []).flatMap((release) => {
        if (!release) return []
        const infoHash = torrentInfoHash(release.hash)
        if (!infoHash) return []
        const source = release.type === 'web' ? 'WEBRip' : release.type === 'bluray' ? 'BluRay' : release.type
        const title = [movie.title, movie.year, release.quality, source, release.video_codec, 'YTS']
          .filter(Boolean)
          .join(' ')
        return [
          {
            id: infoHash,
            protocol: 'torrent',
            title,
            kind: 'movie',
            size: release.size_bytes ?? null,
            publishedAt: releaseDate(
              release.date_uploaded_unix === undefined ? undefined : release.date_uploaded_unix * 1000,
            ),
            source: { name: 'YTS' },
            infoUrl: movie.url,
            ...(imdbId ? { subject: { imdbId } } : {}),
            torrent: {
              magnetUri: torrentMagnet(infoHash, title),
              torrentUrl: webLink(release.url),
              infoHash,
              seeders: count(release.seeds),
              leechers: count(release.peers),
            },
          },
        ]
      })
    })
    return { items }
  },
}
