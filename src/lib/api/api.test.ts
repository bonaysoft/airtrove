import type { ReleaseSearchAsked } from '@shared/fulfilment-rules'
import type { CatalogAlbum, CatalogAlbumEdition } from '@shared/types/views'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileRelease, streamedSearch } from '@/test/releases'
import {
  ApiError,
  createDownload,
  discoverBooks,
  getBookDetails,
  getMusicAlbumDetails,
  getSeasonAvailability,
  getTitleAvailability,
  readMusicChart,
  removeLibraryResource,
  saveLibraryResource,
  searchBooks,
  searchMusicAlbums,
  streamReleaseSearch,
} from '.'
import { findMusicProfiles, linkMusicProfile, syncConnector } from './connectors'
import { checkDownloaderHealth } from './downloaders'
import { checkIndexerHealth } from './indexers'
import { checkMediaSourceHealth } from './media-sources'
import { changeSubscription, followSubject } from './subscriptions'

describe('resource api client', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('builds book provider request paths with encoded media keys', async () => {
    const fetch = stubJsonFetch({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } })

    await searchBooks({ query: 'matilda dahl', page: 2 })
    await getBookDetails('airmeta:book:ol-OL45883W')

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/catalog/books?q=matilda+dahl&page=2',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/catalog/books/airmeta%3Abook%3Aol-OL45883W',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('builds default resource discovery request paths', async () => {
    const fetch = stubJsonFetch({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } })

    await discoverBooks({ mode: 'subject', period: 'daily', subject: 'fantasy', page: 3, pageSize: 30 })
    await readMusicChart('albums-top', { genre: 152, page: 2, pageSize: 30 })

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/catalog/books?subject=fantasy&page=3&pageSize=30',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/charts/albums-top/entries?genre=152&page=2&pageSize=30',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('builds music provider request paths with encoded query parameters', async () => {
    const fetch = stubJsonFetch({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } })

    await searchMusicAlbums({ query: 'radiohead ok computer', page: 2 })
    expect(fetch).toHaveBeenCalledWith(
      '/api/catalog/albums?q=radiohead+ok+computer&page=2',
      expect.objectContaining({ credentials: 'include' }),
    )

    const albumKey = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'
    const albumFetch = stubJsonFetch({ mediaKey: albumKey, preferredEdition: null, links: {} })
    await getMusicAlbumDetails(albumKey)
    expect(albumFetch).toHaveBeenCalledWith(
      '/api/catalog/albums/airmeta%3Aalbum%3Amb-b1392450-e666-3926-a536-22c65f834433',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('reconciles separate album and edition resources with the existing album view', async () => {
    const albumKey = 'airmeta:album:mb-12345678-1234-4234-8234-123456789abc'
    const editionKey = 'musicbrainz:release:22345678-1234-4234-8234-123456789abc'
    const common = {
      albumId: albumKey.split(':')[2] as string,
      idAliases: [],
      externalIds: [{ source: 'musicbrainz', type: 'release-group', id: '12345678-1234-4234-8234-123456789abc' }],
      artist: null,
      artists: [],
      firstReleaseDate: '2020',
      releaseYear: '2020',
      releaseDate: '2021',
      country: 'JP',
      primaryType: 'Album',
      secondaryTypes: [],
      disambiguation: null,
      coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
      aliases: [],
    }
    const edition: CatalogAlbumEdition = {
      ...common,
      mediaKey: editionKey,
      title: 'Edition',
      resourceType: 'edition',
      albumMediaKey: albumKey,
      barcode: null,
      status: 'Official',
      formats: ['CD'],
      links: {},
      discs: [
        {
          position: 2,
          title: null,
          format: 'CD',
          trackCount: 1,
          tracks: [
            {
              position: 1,
              number: '1',
              title: 'Track',
              lengthMs: 123,
              externalIds: [],
              songKey: null,
              isrcs: [],
            },
          ],
        },
      ],
    }
    const album: CatalogAlbum = {
      ...common,
      mediaKey: albumKey,
      title: 'Album',
      resourceType: 'album',
      preferredEdition: edition,
      links: {},
    }
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(album), { headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(edition), { headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    const albumView = await getMusicAlbumDetails(albumKey)
    const editionView = await getMusicAlbumDetails(editionKey)
    expect(albumView).toMatchObject({
      detailMediaKey: albumKey,
      releaseMbid: '22345678-1234-4234-8234-123456789abc',
      media: [{ position: 2, tracks: [{ position: 1, title: 'Track' }] }],
    })
    expect(editionView).toMatchObject({ detailMediaKey: editionKey, resourceType: 'edition', media: albumView.media })
    expect(fetch.mock.calls[1][0]).toBe(`/api/catalog/album-editions/${encodeURIComponent(editionKey)}`)
  })

  it('saves and removes resource library items by encoded media key', async () => {
    const fetch = stubJsonFetch({ item: null })
    const input = {
      kind: 'book' as const,
      mediaKey: 'airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59',
    }

    await saveLibraryResource(input)
    await removeLibraryResource(input)

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/library/items/airmeta%3Abook%3Aam-01a27b62-3357-7afc-a8f4-40381b5ded59',
      expect.objectContaining({
        body: JSON.stringify({}),
        credentials: 'include',
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        method: 'PUT',
      }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/library/items/airmeta%3Abook%3Aam-01a27b62-3357-7afc-a8f4-40381b5ded59',
      expect.objectContaining({
        credentials: 'include',
        method: 'DELETE',
      }),
    )
  })

  it('sends a follow as JSON and a change to it as a merge patch, which the server reads [spec: follows/choice]', async () => {
    const fetch = stubJsonFetch({})
    await followSubject('airmeta:artist:mb-a1', { mode: 'auto', scope: 'all' })
    await changeSubscription('airmeta:artist:mb-a1', { mode: 'notify' })

    const calls = fetch.mock.calls as Array<[string, RequestInit]>
    expect(calls.map(([path]) => path)).toEqual([
      '/api/subscriptions/airmeta%3Aartist%3Amb-a1',
      '/api/subscriptions/airmeta%3Aartist%3Amb-a1',
    ])
    expect(calls.map(([, init]) => new Headers(init.headers).get('content-type'))).toEqual([
      'application/json',
      'application/merge-patch+json',
    ])
    expect(fetch.mock.calls.map(([, init]) => [(init as RequestInit).method, (init as RequestInit).body])).toEqual([
      ['PUT', JSON.stringify({ mode: 'auto', scope: 'all' })],
      ['PATCH', JSON.stringify({ mode: 'notify' })],
    ])
  })

  it('uses the resource library endpoint for watched media keys', async () => {
    const fetch = stubJsonFetch({ item: null })
    const input = {
      kind: 'music' as const,
      mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433',
      status: 'watched' as const,
    }

    await saveLibraryResource(input)

    expect(fetch).toHaveBeenCalledWith(
      '/api/library/items/airmeta%3Aalbum%3Amb-b1392450-e666-3926-a536-22c65f834433',
      expect.objectContaining({
        body: JSON.stringify({ status: 'watched' }),
        credentials: 'include',
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        method: 'PUT',
      }),
    )
  })

  it('names the work to search for and leaves its queries to the server', async () => {
    const fetch = vi.fn(async () => streamedSearch([]))
    vi.stubGlobal('fetch', fetch)

    await streamReleaseSearch({ mediaKey: 'airmeta:book:ol-OL45804W', target: 'ebook' }, () => undefined)
    await streamReleaseSearch({ mediaKey: 'tmdb:tv:1399', season: 2, protocol: 'cloudshare' }, () => undefined)

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/torrents?mediaKey=airmeta%3Abook%3Aol-OL45804W&target=ebook&view=full',
      expect.objectContaining({ credentials: 'include' }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/torrents?mediaKey=tmdb%3Atv%3A1399&season=2&protocol=cloudshare&view=full',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('reads a streamed search line by line, however the lines are cut [spec: indexing/search/manual-streamed]', async () => {
    const asked = { queries: ['Dune'], target: { kind: 'video' } } as unknown as ReleaseSearchAsked
    const body = await streamedSearch([fileRelease('Dune [FLAC]')], { failedSources: ['Slow'], search: asked }).text()
    const encoder = new TextEncoder()
    const chunks = [body.slice(0, 7), body.slice(7, 90), body.slice(90)].map((part) => encoder.encode(part))
    const fetch = vi.fn(
      async (_path: string, _init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk)
              controller.close()
            },
          }),
        ),
    )
    vi.stubGlobal('fetch', fetch)
    const heard: unknown[] = []

    const answered = await streamReleaseSearch({ mediaKey: 'tmdb:movie:438631' }, (event) => heard.push(event))

    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Accept')).toBe('application/x-ndjson')
    expect(answered).toEqual({ search: asked })
    expect(heard).toEqual([
      expect.objectContaining({ items: [], completed: 0, total: 1 }),
      expect.objectContaining({ items: [expect.objectContaining({ title: 'Dune [FLAC]' })], failedSources: ['Slow'] }),
    ])
  })

  it('fails a streamed search that ends on a problem', async () => {
    const lines = [
      { type: 'progress', items: [], failedSources: [], completed: 0, total: 1 },
      { type: 'problem', status: 502, problemType: 'indexer-search-failed', title: 'Failed', detail: 'down' },
    ]
    vi.stubGlobal('fetch', async () => new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join('')))

    const failure = await streamReleaseSearch({ mediaKey: 'tmdb:movie:438631' }, () => undefined).catch((e) => e)

    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({ status: 502, problemType: 'indexer-search-failed', message: 'down' })
  })

  it('identifies browser download creation requests', async () => {
    const fetch = stubJsonFetch({ item: { status: 'submitted' } })

    await createDownload({
      downloaderId: 'downloader-1',
      resourceRef: 'torrent-ref:v1:opaque',
    })

    expect(fetch).toHaveBeenCalledWith(
      '/api/downloads',
      expect.objectContaining({
        headers: expect.objectContaining({ 'Idempotency-Key': expect.stringMatching(/^[0-9a-f-]{36}$/) }),
        method: 'POST',
      }),
    )
  })

  it('uses the same download creation endpoint without a downloader for local handoff', async () => {
    const source = { id: 'local:source', kind: 'magnet', href: 'magnet:?xt=urn:btih:test' }
    const fetch = stubJsonFetch(source)
    expect(await createDownload({ resourceRef: 'torrent-ref:v1:opaque' })).toEqual(source)
    expect(fetch).toHaveBeenCalledWith(
      '/api/downloads',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ resourceRef: 'torrent-ref:v1:opaque' }),
        headers: expect.not.objectContaining({ 'Idempotency-Key': expect.anything() }),
      }),
    )
  })

  it('uses resource-shaped profile, connector, sync-job, and health endpoints', async () => {
    const fetch = stubJsonFetch({})

    await findMusicProfiles('netease', 'https://music.163.com/#/user/home?id=32953014')
    await linkMusicProfile({ kind: 'netease', profileId: '32953014' })
    await syncConnector('connector-1')
    await checkIndexerHealth('indexer-1')
    await checkMediaSourceHealth('source-1')
    await checkDownloaderHealth('downloader-1')

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/music-profiles?platform=netease&q=https%3A%2F%2Fmusic.163.com%2F%23%2Fuser%2Fhome%3Fid%3D32953014',
      expect.not.objectContaining({ method: expect.anything() }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/connectors',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ kind: 'netease', profileId: '32953014' }),
      }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      '/api/connector-sync-jobs',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ connectorId: 'connector-1' }),
        headers: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      4,
      '/api/indexers/indexer-1/health',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      5,
      '/api/media-sources/source-1/health',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    )
    expect(fetch).toHaveBeenNthCalledWith(
      6,
      '/api/downloaders/downloader-1/health',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    )
  })

  it('asks for availability in batches of 50 and for a season by its path', async () => {
    const fetch = stubJsonFetch({ items: [{ mediaKey: 'k' }] })
    const keys = Array.from({ length: 51 }, (_, index) => `tmdb:movie:${index + 1}`)

    expect(await getTitleAvailability([...keys, 'tmdb:movie:1'])).toHaveLength(2)
    await getSeasonAvailability(1399, 2)

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls[0]?.[0]).toBe(
      `/api/availability?mediaKeys=${encodeURIComponent(keys.slice(0, 50).join(','))}`,
    )
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/availability?mediaKeys=tmdb%3Amovie%3A51')
    expect(fetch.mock.calls[2]?.[0]).toBe('/api/availability/series/1399/seasons/2')
  })
})

function stubJsonFetch(payload: unknown) {
  const fetch = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(payload), { status: 200 })))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
