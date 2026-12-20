import type { Env } from '@server/env'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Deps } from '../usecases/deps'
import type { AcquisitionEnv } from './env'
import { isDownloadableRelease, registerTorrentRoutes, serializeTorrent } from './torrents'

const secret = 'torrent-serialization-test-secret'
const item: IndexerSearchItem = {
  id: 'candidate-1',
  downloadTarget: null,
  title: 'Test Movie 2026 1080p WEB-DL',
  fileName: 'test-movie.torrent',
  indexer: 'Private Indexer',
  size: 1_000,
  seeders: 10,
  leechers: 1,
  files: 1,
  protocol: 'torrent',
  publishDate: null,
  downloadUrl: 'https://example.test/test-movie.torrent',
  magnetUrl: null,
  infoUrl: null,
  infoHash: 'abc',
  categories: ['Movies'],
  categoryIds: [2000],
  indexerFlags: [],
  imdbId: null,
  tmdbId: 123,
  tvdbId: null,
}

describe('torrent serialization', () => {
  it('rejects a book search without an explicit target before contacting an indexer', async () => {
    const app = new Hono<AcquisitionEnv>()
    registerTorrentRoutes(app)
    const env = {
      PUBLIC_APP_ORIGIN: 'https://app.test',
      authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
    } as Env
    const response = await app.request('/torrents?mediaKey=openlibrary%3Awork%3AOL1W&q=Book', undefined, env)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ status: 422, type: 'https://app.test/problems/validation-error' })
  })

  it('searches free text for music, and refuses free text beside the key of a song', async () => {
    const searched: unknown[] = []
    const deps = {
      indexersRepo: { listEnabled: async () => [{ id: 'index', kind: 'torznab', config: {} }] },
      indexerGateways: {
        torznab: {
          capabilities: async () => ({ kinds: ['album', 'song'], reach: 'aggregator', routed: false }),
          search: async (_config: unknown, input: unknown) => {
            searched.push(input)
            return [{ ...item, title: 'Artist - Song [FLAC]', protocol: 'http', categoryIds: [3000] }]
          },
        },
      },
      releaseSearchesRepo: { save: async () => {} },
    } as unknown as Deps
    const app = new Hono<AcquisitionEnv>()
    app.use('*', async (c, next) => {
      c.set('deps', deps)
      c.set('principal', { userId: 'admin', role: 'admin' })
      await next()
    })
    registerTorrentRoutes(app)
    const env = { PUBLIC_APP_ORIGIN: 'https://app.test', downloadResourceRefSecret: secret } as Env
    const songKey = encodeURIComponent('airmeta:song:0190a1b2-c3d4-7e5f-8a6b-1c2d3e4f5a6b')

    const response = await app.request('/torrents?q=Artist+Song&target=music&view=full', undefined, env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [{ title: 'Artist - Song [FLAC]' }] })
    expect(searched).toEqual([expect.objectContaining({ query: 'Artist Song', searchType: 'audiosearch' })])
    const named = await app.request(`/torrents?mediaKey=${songKey}&q=Artist+Song&target=music`, undefined, env)
    expect(named.status).toBe(422)
    const untargeted = await app.request(`/torrents?mediaKey=${songKey}`, undefined, env)
    expect(untargeted.status).toBe(422)
    expect(searched).toHaveLength(1)
  })

  it('omits the indexer and resource reference from the default compact view', async () => {
    const candidate = await serializeTorrent(secret, 'user-1', 'tmdb:movie:123', item, undefined, 'compact')

    expect(candidate).not.toHaveProperty('indexer')
    expect(candidate).not.toHaveProperty('resourceRef')
    expect(candidate.links.self).toMatch(/^\/api\/torrents\/torrent:/)
  })

  it('includes the indexer in the full view without exposing the resource reference', async () => {
    const candidate = await serializeTorrent(secret, 'user-1', 'tmdb:movie:123', item, undefined, 'full')

    expect(candidate).toHaveProperty('indexer', 'Private Indexer')
    expect(candidate).not.toHaveProperty('resourceRef')
  })

  it('includes the resource reference only for direct candidate retrieval', async () => {
    const candidate = await serializeTorrent(secret, 'user-1', 'tmdb:movie:123', item, undefined, 'compact', {
      includeResourceRef: true,
    })

    expect(candidate.resourceRef).toMatch(/^torrent-ref:v1:/)
    expect(candidate.resourceRefExpiresAt).toEqual(expect.any(String))
  })

  it('keeps a release the index serves as a file, marked as a direct download without seeders [spec: indexing/releases/http-release]', async () => {
    const file: IndexerSearchItem = {
      ...item,
      title: 'Radiohead - Airbag [FLAC]',
      protocol: 'http',
      seeders: null,
      leechers: null,
      infoHash: null,
      downloadUrl: 'https://airindex.test/dl/token',
    }
    expect(isDownloadableRelease(file)).toBe(true)
    expect(isDownloadableRelease({ ...file, downloadUrl: 'ftp://airindex.test/dl/token' })).toBe(false)
    expect(isDownloadableRelease({ ...file, protocol: 'usenet' })).toBe(false)
    expect(isDownloadableRelease(item)).toBe(true)
    const candidate = await serializeTorrent(secret, 'user-1', 'airmeta:song:am-1', file, 'music', 'full')
    expect(candidate).toMatchObject({ sourceType: 'http', availability: { tier: 'direct' } })
  })
})
