import type { LatestRelease } from '@shared/types/platform'
import { z } from 'zod'
import { normalizeVersion } from '../domain/version'
import type { ReleaseCatalog, UpstreamBase } from '../ports'

const UPSTREAM_API_URL = 'https://api.github.com/repos/bonaysoft/airtrove'
const UPSTREAM_BRANCH = 'main'

const SUCCESS_TTL_MS = 6 * 60 * 60 * 1000
const FAILURE_TTL_MS = 15 * 60 * 1000
const TIMEOUT_MS = 5_000

interface CachedAnswer<T> {
  value: T
  expiresAt: number
}

const releaseCache = new Map<string, CachedAnswer<LatestRelease | null>>()
const baseCache = new Map<string, CachedAnswer<UpstreamBase>>()

export function resetReleaseCache() {
  releaseCache.clear()
  baseCache.clear()
}

const releaseSchema = z.object({
  tag_name: z.string().trim().min(1),
  html_url: z.string().trim().min(1),
  body: z.string().nullable().optional(),
  published_at: z.string().nullable().optional(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
})

const comparisonSchema = z.object({
  merge_base_commit: z.object({ commit: z.object({ committer: z.object({ date: z.iso.datetime() }) }) }),
})

function parseRelease(payload: unknown): LatestRelease | null {
  const parsed = releaseSchema.safeParse(payload)
  if (!parsed.success || parsed.data.draft || parsed.data.prerelease) return null
  const { tag_name: tagName, html_url: url, body, published_at: publishedAt } = parsed.data
  return {
    version: normalizeVersion(tagName),
    tagName,
    url,
    notes: body?.trim() || null,
    publishedAt: publishedAt?.trim() || null,
  }
}

export function createGitHubReleases(
  apiUrl: string = UPSTREAM_API_URL,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): ReleaseCatalog {
  const ask = (url: string) =>
    fetcher(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'airtrove' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })

  async function cached<T>(
    cache: Map<string, CachedAnswer<T>>,
    url: string,
    failed: T,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const currentTime = now()
    const known = cache.get(url)
    if (known && known.expiresAt > currentTime) return known.value
    const value = await ask(url)
      .then(read)
      .catch(() => failed)
    cache.set(url, { value, expiresAt: currentTime + (value === failed ? FAILURE_TTL_MS : SUCCESS_TTL_MS) })
    return value
  }

  return {
    latest: () =>
      cached(releaseCache, `${apiUrl}/releases/latest`, null, async (response) =>
        response.ok ? parseRelease(await response.json()) : null,
      ),
    upstreamBase: (commit) =>
      cached<UpstreamBase>(
        baseCache,
        `${apiUrl}/compare/${UPSTREAM_BRANCH}...${encodeURIComponent(commit)}?per_page=1&page=2`,
        'unavailable',
        async (response) => {
          if (response.status === 404) return 'unknown'
          if (!response.ok) return 'unavailable'
          const comparison = comparisonSchema.parse(await response.json())
          return { committedAt: comparison.merge_base_commit.commit.committer.date }
        },
      ),
  }
}
