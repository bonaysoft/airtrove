import type { TorrentFull } from '@shared/types/acquisition'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { searchIndexerOnce } from '@/lib/api'
import {
  automaticReleaseResultLimit,
  searchMediaReleasesInSteps,
  searchResourceReleasesInSteps,
} from './release-search'

vi.mock('@/lib/api', () => ({
  searchIndexerOnce: vi.fn(),
}))

afterEach(() => {
  vi.clearAllMocks()
})

describe('release search orchestration', () => {
  it('stops when its signal aborts: the running request is aborted, no further step starts, and it rejects [spec: search/release-search-dialog]', async () => {
    const signals: (AbortSignal | undefined)[] = []
    vi.mocked(searchIndexerOnce).mockImplementation(
      (_input, signal) =>
        new Promise((_resolve, reject) => {
          signals.push(signal)
          signal?.addEventListener('abort', () => reject(signal.reason))
        }),
    )
    const controller = new AbortController()
    const searching = searchMediaReleasesInSteps(mediaInput(), () => undefined, { signal: controller.signal })
    await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0))
    const started = signals.length
    controller.abort()

    await expect(searching).rejects.toBeDefined()
    expect(signals.every((signal) => signal?.aborted)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(vi.mocked(searchIndexerOnce)).toHaveBeenCalledTimes(started)
  })

  it('searches the original and English titles first and stops when they find enough valid releases', async () => {
    vi.mocked(searchIndexerOnce).mockImplementation(async ({ query }) => ({
      results:
        query === 'Original Title 2026'
          ? releases('Original Title', automaticReleaseResultLimit)
          : releases('English Title', automaticReleaseResultLimit, 100),
    }))

    const outcome = await searchMediaReleasesInSteps(mediaInput(), () => undefined)

    expect(vi.mocked(searchIndexerOnce).mock.calls.map(([input]) => input.query)).toEqual([
      'Original Title 2026',
      'English Title 2026',
    ])
    expect(outcome.items).toHaveLength(automaticReleaseResultLimit * 2)
    expect(outcome.stoppedEarly).toBe(true)
  })

  it('uses one preferred query when the original and English titles are the same', async () => {
    vi.mocked(searchIndexerOnce).mockResolvedValue({
      results: releases('Original Title', automaticReleaseResultLimit),
    })

    const outcome = await searchMediaReleasesInSteps(
      {
        ...mediaInput(),
        englishTitle: 'Original Title',
        localizedTitle: 'Original Title',
      },
      () => undefined,
    )

    expect(searchIndexerOnce).toHaveBeenCalledOnce()
    expect(searchIndexerOnce).toHaveBeenCalledWith({ query: 'Original Title 2026' }, undefined)
    expect(outcome.items).toHaveLength(automaticReleaseResultLimit)
    expect(outcome.stoppedEarly).toBe(true)
  })

  it('searches supplemental titles two at a time and stops before remaining aliases', async () => {
    let active = 0
    let maxActive = 0
    vi.mocked(searchIndexerOnce).mockImplementation(async ({ query }) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await Promise.resolve()
      active -= 1
      if (query === 'Original Title 2026') return { results: releases('Original Title', 1) }
      if (query === 'English Title 2026') return { results: releases('English Title', 15, 100) }
      if (query === '本地标题 2026') return { results: releases('本地标题', 15, 200) }
      return { results: [] }
    })

    const outcome = await searchMediaReleasesInSteps(mediaInput(), () => undefined)

    expect(searchIndexerOnce).toHaveBeenCalledTimes(4)
    expect(vi.mocked(searchIndexerOnce).mock.calls.map(([input]) => input.query)).toEqual([
      'Original Title 2026',
      'English Title 2026',
      '本地标题 2026',
      'Alias One 2026',
    ])
    expect(maxActive).toBe(2)
    expect(outcome.items).toHaveLength(31)
    expect(outcome.stoppedEarly).toBe(true)
  })

  it('searches every title only when exhaustive search is requested', async () => {
    vi.mocked(searchIndexerOnce).mockResolvedValue({ results: [] })

    const outcome = await searchMediaReleasesInSteps(mediaInput(), () => undefined, { exhaustive: true })

    expect(vi.mocked(searchIndexerOnce).mock.calls.map(([input]) => input.query)).toEqual([
      'Original Title 2026',
      'English Title 2026',
      '本地标题 2026',
      'Alias One 2026',
      'Alias Two 2026',
    ])
    expect(outcome.stoppedEarly).toBe(false)
  })

  it('reports only newly accepted and deduplicated results for each search step', async () => {
    const duplicate = release('duplicate', 'Original Title 2026 1080p')
    const sameCandidate = release('duplicate', '本地标题 2026 1080p')
    vi.mocked(searchIndexerOnce)
      .mockResolvedValueOnce({ results: [duplicate] })
      .mockResolvedValueOnce({ results: [sameCandidate] })
      .mockResolvedValue({ results: [] })
    const counts: number[] = []

    await searchMediaReleasesInSteps(mediaInput(), (progress) => {
      const completed = progress.steps.find((step) => step.status === 'completed')
      if (completed?.resultCount != null) counts.push(completed.resultCount)
    })

    expect(counts).toContain(1)
    expect(counts).toContain(0)
  })
})

function mediaInput() {
  return {
    query: 'Original Title 2026',
    title: 'Original Title',
    originalTitle: 'Original Title',
    localizedTitle: '本地标题',
    englishTitle: 'English Title',
    aliases: ['Alias One', 'Alias Two'],
    year: '2026',
    kind: 'movie' as const,
  }
}

function releases(title: string, count: number, offset = 0) {
  return Array.from({ length: count }, (_, index) =>
    release(`release-${offset + index}`, `${title} 2026 1080p WEB-DL ${offset + index}`),
  )
}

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

it('does not repeat the same empty song query after server fallback [spec: indexing/manual-once]', async () => {
  vi.mocked(searchIndexerOnce).mockResolvedValue({ results: [] })
  expect(await searchResourceReleasesInSteps({ target: 'music', query: 'Airbag' }, () => undefined)).toEqual({
    items: [],
    stoppedEarly: false,
  })
  expect(searchIndexerOnce).toHaveBeenCalledTimes(1)
})
