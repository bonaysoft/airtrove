import type { ImportListProvider } from '@shared/types/subscriptions'

export interface ImportListRef {
  provider: ImportListProvider
  externalId: string
  url: string
}

export function parseImportListUrl(input: string): ImportListRef | null {
  const raw = input.trim()
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '')
  const parts = url.pathname.split('/').filter(Boolean)
  if (host === 'letterboxd.com') {
    const [user, kind, slug] = parts
    if (user && kind === 'watchlist') {
      return {
        provider: 'letterboxd',
        externalId: `${user}/watchlist`,
        url: `https://letterboxd.com/${user}/watchlist/`,
      }
    }
    if (user && kind === 'list' && slug) {
      return {
        provider: 'letterboxd',
        externalId: `${user}/${slug}`,
        url: `https://letterboxd.com/${user}/list/${slug}/`,
      }
    }
    return null
  }
  if (host === 'themoviedb.org') {
    const id = parts[0] === 'list' ? parts[1]?.match(/^(\d+)/)?.[1] : undefined
    return id ? { provider: 'tmdb', externalId: id, url: `https://www.themoviedb.org/list/${id}` } : null
  }
  if (host === 'mdblist.com') {
    const [lists, user, slug] = parts
    return lists === 'lists' && user && slug
      ? { provider: 'mdblist', externalId: `${user}/${slug}`, url: `https://mdblist.com/lists/${user}/${slug}` }
      : null
  }
  return null
}

export function isImdbLink(input: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[a-z0-9-]+\.)*imdb\.com(?:[/:?#]|$)/i.test(input.trim())
}

export type ImportedStatus = 'saved' | 'watched'

export const IMPORT_FIRST_REQUESTS = 10
export const LIST_SEASON_NUMBER = 1
export const IMPORT_RECENT_MS = 30 * 24 * 60 * 60 * 1000

export interface ImportRequestCandidate {
  mediaKey: string
  at: string | null
  retry: boolean
}

export function chooseImportRequests(
  candidates: readonly ImportRequestCandidate[],
  firstSync: boolean,
  now: number,
): Set<string> {
  const chosen = new Set(candidates.filter((item) => item.retry).map((item) => item.mediaKey))
  const fresh = candidates.filter((item) => !item.retry)
  if (firstSync && fresh.length <= IMPORT_FIRST_REQUESTS) {
    for (const item of fresh) chosen.add(item.mediaKey)
    return chosen
  }
  const since = now - IMPORT_RECENT_MS
  const recent = fresh
    .flatMap((item) => {
      const at = item.at ? Date.parse(item.at) : Number.NaN
      return Number.isFinite(at) && at >= since ? [{ mediaKey: item.mediaKey, at }] : []
    })
    .sort((a, b) => b.at - a.at)
  for (const item of firstSync ? recent.slice(0, IMPORT_FIRST_REQUESTS) : recent) chosen.add(item.mediaKey)
  if (!firstSync) for (const item of fresh) if (item.at === null) chosen.add(item.mediaKey)
  return chosen
}
