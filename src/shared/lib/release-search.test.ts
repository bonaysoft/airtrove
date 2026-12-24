import type { TorrentFull } from '@shared/types/acquisition'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, streamReleaseSearch } from '@/shared/api'
import { searchReleases } from './release-search'

vi.mock('@/shared/api', async (original) => ({
  ApiError: (await original<typeof import('@/shared/api')>()).ApiError,
  streamReleaseSearch: vi.fn(),
}))

afterEach(() => {
  vi.clearAllMocks()
})

function answers(answer: (input: Parameters<typeof streamReleaseSearch>[0]) => Promise<Answer>) {
  vi.mocked(streamReleaseSearch).mockImplementation(async (input, onProgress) => {
    const { items, search, failedSources = [] } = await answer(input)
    onProgress({ type: 'progress', items, failedSources, completed: 1, total: 1 })
    return search ? { search } : {}
  })
}
type Answer = { items: TorrentFull[]; search?: typeof asked; failedSources?: string[] }

const BOOK = { mediaKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59', target: 'ebook' as const }
const asked = {
  queries: ['1984 乔治·奥威尔'],
  target: {
    kind: 'book' as const,
    bookFormat: 'ebook' as const,
    subject: { titles: ['1984'], creators: ['乔治·奥威尔'], year: '2010', imdbId: null, tmdbId: null },
  },
}

describe('release search orchestration', () => {
  it('stops when its signal aborts: the running request is aborted and it rejects [spec: search/release-search-dialog]', async () => {
    const signals: (AbortSignal | undefined)[] = []
    vi.mocked(streamReleaseSearch).mockImplementation(
      (_input, _onProgress, signal) =>
        new Promise((_resolve, reject) => {
          signals.push(signal)
          signal?.addEventListener('abort', () => reject(signal.reason))
        }),
    )
    const controller = new AbortController()
    const searching = searchReleases(BOOK, () => undefined, { signal: controller.signal })
    await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0))
    controller.abort()

    await expect(searching).rejects.toBeDefined()
    expect(signals.every((signal) => signal?.aborted)).toBe(true)
    expect(vi.mocked(streamReleaseSearch)).toHaveBeenCalledTimes(1)
  })

  it('names only the work, and keeps what the server asked for it', async () => {
    answers(async () => ({ items: [release('r1', '1984 - 乔治·奥威尔 epub')], search: asked }))

    const outcome = await searchReleases(BOOK, () => undefined)

    expect(vi.mocked(streamReleaseSearch).mock.calls.map(([input]) => input)).toEqual([BOOK])
    expect(outcome.asked).toEqual(asked)
    expect(outcome.items.map((item) => item.id)).toEqual(['r1'])
  })

  it('asks for shares beside torrents and keeps each release once', async () => {
    const film = { mediaKey: 'tmdb:movie:438631' }
    answers(async (input) =>
      input.protocol
        ? { items: [release('same', 'Dune 2021 1080p'), release('share', 'Dune 2021 share')] }
        : { items: [release('same', 'Dune 2021 1080p')], search: asked },
    )

    const outcome = await searchReleases(film, () => undefined, { shares: true })

    expect(vi.mocked(streamReleaseSearch).mock.calls.map(([input]) => input)).toEqual([
      film,
      { ...film, protocol: 'cloudshare' },
    ])
    expect(outcome.items.map((item) => item.id).sort()).toEqual(['same', 'share'])
    expect(outcome.shares).toBe('searched')
  })

  it('says when no indexer serves shares', async () => {
    answers(async (input) => {
      if (input.protocol)
        throw new ApiError('No indexer serves shares', 503, {
          type: 'https://app.test/problems/share-indexers-not-configured',
        })
      return { items: [], search: asked }
    })

    const outcome = await searchReleases({ mediaKey: 'tmdb:movie:438631' }, () => undefined, { shares: true })

    expect(outcome.shares).toBe('unconfigured')
  })
})

it('asks the server once and does not repeat an empty search [spec: indexing/search/manual-once]', async () => {
  answers(async () => ({ items: [], search: asked }))
  expect(await searchReleases({ mediaKey: 'airmeta:song:x', target: 'music' }, () => undefined)).toEqual({
    items: [],
    asked,
  })
  expect(streamReleaseSearch).toHaveBeenCalledTimes(1)
})

function release(id: string, title: string): TorrentFull {
  return {
    id,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'Test',
    size: 1_000,
    quality: testQuality,
    availability: { tier: 'low' },
    seeders: 1,
    leechers: 0,
    files: 1,
    publishDate: null,
    links: { self: `/api/torrents/${id}` },
    resourceRef: `torrent-ref:v1:${id}`,
    resourceRefExpiresAt: '2026-08-08T00:00:00.000Z',
    sourceType: 'torrent_url',
    infoUrl: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
  }
}

const testQuality: TorrentFull['quality'] = {
  resolution: '1080p',
  source: 'webdl',
  codec: null,
  hdr: null,
  audio: null,
  tier: 'good',
  warnings: [],
}

describe('a search streamed as it runs [spec: indexing/search/manual-streamed]', () => {
  it('reports each indexer answer as it arrives, counting the indexers of both searches still searching', async () => {
    let finishShares!: () => void
    vi.mocked(streamReleaseSearch).mockImplementation(async (input, onProgress) => {
      if (!input.protocol) {
        onProgress({ type: 'progress', items: [], failedSources: [], completed: 0, total: 2 })
        await Promise.resolve()
        onProgress({
          type: 'progress',
          items: [release('fast', 'Dune fast')],
          failedSources: [],
          completed: 1,
          total: 2,
        })
        onProgress({ type: 'progress', items: [], failedSources: ['Slow'], completed: 2, total: 2 })
        return { search: asked }
      }
      onProgress({ type: 'progress', items: [], failedSources: [], completed: 0, total: 1 })
      await new Promise<void>((resolve) => {
        finishShares = resolve
      })
      onProgress({
        type: 'progress',
        items: [release('share', 'Dune share')],
        failedSources: [],
        completed: 1,
        total: 1,
      })
      return {}
    })
    const heard: { progress: string; ids: string[]; failed: string[] }[] = []
    const searching = searchReleases(
      { mediaKey: 'tmdb:movie:438631' },
      (progress, items, failed) =>
        heard.push({
          progress: `${progress.completed}/${progress.total} ${progress.active}`,
          ids: items.map(({ id }) => id),
          failed,
        }),
      { shares: true },
    )
    await vi.waitFor(() => expect(heard.at(-1)?.progress).toBe('2/3 1'))
    expect(heard.find(({ ids }) => ids.includes('fast'))?.progress).toBe('1/3 2')
    expect(heard.at(-1)).toMatchObject({ ids: ['fast'], failed: ['Slow'] })

    finishShares()
    const outcome = await searching
    expect(heard.at(-1)).toMatchObject({ progress: '3/3 0', ids: ['fast', 'share'] })
    expect(outcome).toMatchObject({ asked, shares: 'searched', failedSources: ['Slow'] })
  })
})
