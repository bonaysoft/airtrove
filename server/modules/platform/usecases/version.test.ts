import type { LatestRelease } from '@shared/types/platform'
import { UPSTREAM_REPOSITORY_URL } from '@shared/version'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGitHubReleases, resetReleaseCache } from '../gateways/github-releases'
import type { ReleaseCatalog, UpstreamBase } from '../ports'
import { getInstanceVersion } from './version'

afterEach(() => {
  resetReleaseCache()
})

const PATCH: LatestRelease = {
  version: '1.1.1',
  tagName: 'v1.1.1',
  url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.1.1',
  notes: null,
  publishedAt: '2026-12-21T09:50:03Z',
}

function catalog(latest: LatestRelease, base: UpstreamBase = 'unknown'): ReleaseCatalog {
  return { latest: async () => latest, upstreamBase: async () => base }
}

describe('getInstanceVersion', () => {
  it('does not offer a patch release to a build of main made after it, and offers it to an earlier one [spec: instance/held-release-not-offered]', async () => {
    const after = catalog(PATCH, { committedAt: '2026-12-24T13:09:39Z' })
    const before = catalog(PATCH, { committedAt: '2026-12-20T00:00:00Z' })

    expect(await getInstanceVersion({ releases: after }, '1.1.0', '072b17f')).toMatchObject({
      current: '1.1.0',
      latest: PATCH,
      updateAvailable: false,
    })
    expect((await getInstanceVersion({ releases: before }, '1.1.0', '97ad597')).updateAvailable).toBe(true)
  })

  it('offers a newer release to a build upstream does not know, and none while upstream cannot be asked', async () => {
    const offered = async (base: UpstreamBase, commit: string | null) =>
      (await getInstanceVersion({ releases: catalog(PATCH, base) }, '1.1.0', commit)).updateAvailable

    expect(await offered('unknown', 'abc1234')).toBe(true)
    expect(await offered('unavailable', 'abc1234')).toBe(false)
    expect(await offered('unavailable', null)).toBe(true)
  })

  it('marks an update available when the latest release is newer than current', async () => {
    const result = await getInstanceVersion(
      {
        releases: catalog({
          version: '1.2.0',
          tagName: 'v1.2.0',
          url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.2.0',
          notes: 'Added onboarding and update notices.',
          publishedAt: '2026-12-08T00:00:00Z',
        }),
      },
      'v1.0.0',
      'abc1234',
    )

    expect(result).toEqual({
      current: '1.0.0',
      commit: 'abc1234',
      updateAvailable: true,
      latest: {
        version: '1.2.0',
        tagName: 'v1.2.0',
        url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.2.0',
        notes: 'Added onboarding and update notices.',
        publishedAt: '2026-12-08T00:00:00Z',
      },
      repositoryUrl: UPSTREAM_REPOSITORY_URL,
    })
  })

  it('reports no update when current matches or exceeds latest, or when no release catalog is available', async () => {
    const upToDate = await getInstanceVersion(
      {
        releases: catalog({
          version: '1.0.0',
          tagName: 'v1.0.0',
          url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.0.0',
          notes: null,
          publishedAt: null,
        }),
      },
      '1.0.0',
      null,
    )
    expect(upToDate.updateAvailable).toBe(false)

    const withoutCatalog = await getInstanceVersion({}, '1.0.0', null)
    expect(withoutCatalog.updateAvailable).toBe(false)
    expect(withoutCatalog.latest).toBeNull()
  })
})

describe('createGitHubReleases', () => {
  it('caches a valid release for 6 hours, clears on reset, and re-fetches after expiry', async () => {
    let clock = 1_000_000
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://upstream.test/releases/latest')
      expect(init?.headers).toEqual({ Accept: 'application/vnd.github+json', 'User-Agent': 'airtrove' })
      return new Response(
        JSON.stringify({
          tag_name: ' v1.3.0 ',
          html_url: ' https://github.com/bonaysoft/airtrove/releases/tag/v1.3.0 ',
          body: '  Release notes  ',
          published_at: '2026-12-08T01:00:00Z',
          draft: false,
          prerelease: false,
        }),
        { status: 200 },
      )
    })

    const catalog = createGitHubReleases('https://upstream.test', fetcher as unknown as typeof fetch, () => clock)
    const first = await catalog.latest()
    const second = await catalog.latest()

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(first).toEqual({
      version: '1.3.0',
      tagName: 'v1.3.0',
      url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.3.0',
      notes: 'Release notes',
      publishedAt: '2026-12-08T01:00:00Z',
    })
    expect(second).toEqual(first)

    resetReleaseCache()
    await catalog.latest()
    expect(fetcher).toHaveBeenCalledTimes(2)

    clock += 6 * 60 * 60 * 1000
    await catalog.latest()
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('ignores non-ok responses, drafts, prereleases, invalid payloads, and network errors, caching null for 15 minutes', async () => {
    let clock = 1_000_000
    const responses: Array<() => Promise<Response>> = [
      async () => new Response(JSON.stringify({ tag_name: 'v9.0.0', html_url: 'https://x' }), { status: 404 }),
      async () => {
        throw new Error('network down')
      },
      async () =>
        new Response(JSON.stringify({ tag_name: 'v2.0.0', html_url: 'https://x', draft: true }), { status: 200 }),
      async () =>
        new Response(JSON.stringify({ tag_name: 'v2.0.0-rc.1', html_url: 'https://x', prerelease: true }), {
          status: 200,
        }),
      async () => new Response(JSON.stringify({ tag_name: '  ', html_url: 'https://x' }), { status: 200 }),
      async () => new Response(JSON.stringify({ tag_name: 'v2.0.0', html_url: '  ' }), { status: 200 }),
      async () =>
        new Response(JSON.stringify({ tag_name: 'v2.0.0', html_url: 'https://x', body: null, published_at: null }), {
          status: 200,
        }),
    ]
    let index = 0
    const fetcher = vi.fn(() => responses[index++]())
    const catalog = createGitHubReleases('https://upstream.test', fetcher as unknown as typeof fetch, () => clock)

    for (let i = 0; i < 6; i++) {
      expect(await catalog.latest()).toBeNull()
      expect(await catalog.latest()).toBeNull()
      expect(fetcher).toHaveBeenCalledTimes(i + 1)
      clock += 15 * 60 * 1000
    }

    expect(await catalog.latest()).toEqual({
      version: '2.0.0',
      tagName: 'v2.0.0',
      url: 'https://x',
      notes: null,
      publishedAt: null,
    })
  })

  it('reads where a build left the main branch, and tells an unknown commit from an upstream that does not answer', async () => {
    let clock = 1_000_000
    const responses = [
      new Response(JSON.stringify({ merge_base_commit: { commit: { committer: { date: '2026-12-24T13:09:39Z' } } } })),
      new Response('{}', { status: 404 }),
      new Response('{}', { status: 403 }),
      new Response('{}'),
    ]
    const asked: string[] = []
    const releases = createGitHubReleases(
      'https://upstream.test',
      (async (url: string) => {
        asked.push(url)
        return responses[asked.length - 1]
      }) as unknown as typeof fetch,
      () => clock,
    )

    expect(await releases.upstreamBase('072b17f')).toEqual({ committedAt: '2026-12-24T13:09:39Z' })
    expect(await releases.upstreamBase('072b17f')).toEqual({ committedAt: '2026-12-24T13:09:39Z' })
    expect(asked).toEqual(['https://upstream.test/compare/main...072b17f?per_page=1&page=2'])

    expect(await releases.upstreamBase('abc1234')).toBe('unknown')
    expect(await releases.upstreamBase('def5678')).toBe('unavailable')
    clock += 15 * 60 * 1000
    expect(await releases.upstreamBase('abc1234')).toBe('unknown')
    expect(asked).toHaveLength(3)
    expect(await releases.upstreamBase('def5678')).toBe('unavailable')
    expect(asked).toHaveLength(4)
  })
})
