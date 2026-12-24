import { z } from 'zod'

const STORAGE_KEY = 'search.recent'
const LIMIT = 6

const storedRecentSearches = z.object({ version: z.literal(1), queries: z.array(z.string()) })

export function readRecentSearches(): string[] {
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (raw === null) return []
  const parsed = storedRecentSearches.safeParse(parseJson(raw))
  if (!parsed.success) {
    window.localStorage.removeItem(STORAGE_KEY)
    return []
  }
  return parsed.data.queries
}

export function rememberRecentSearch(query: string): string[] {
  const value = query.trim()
  if (!value) return readRecentSearches()
  const key = value.toLocaleLowerCase()
  const queries = [value, ...readRecentSearches().filter((item) => item.toLocaleLowerCase() !== key)].slice(0, LIMIT)
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, queries }))
  return queries
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}
