import type { IndexerServedKind } from '@shared/types/acquisition'
import type { ZodType } from 'zod'
import { IndexerSearchError } from '../../ports'

const SEARCH_TIMEOUT_MS = 15_000

export async function readSiteJson<T>(
  request: URL | string,
  source: string,
  schema: ZodType<T>,
  init: RequestInit = {},
): Promise<T> {
  let response: Response
  try {
    response = await fetch(request, {
      ...init,
      headers: { Accept: 'application/json', 'User-Agent': 'Airtrove', ...init.headers },
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    })
  } catch (error) {
    throw new IndexerSearchError(`${source} search request failed.`, { cause: error })
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new IndexerSearchError(`${source} search failed: ${response.status}`)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    throw new IndexerSearchError(`${source} search returned invalid JSON.`, { cause: error })
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new IndexerSearchError(`${source} search returned an invalid payload.`)
  return parsed.data
}

export function servedKindOf(params: URLSearchParams): IndexerServedKind | undefined {
  return (params.get('kind') as IndexerServedKind | null) ?? undefined
}

export function webLink(value: string | null | undefined): string | undefined {
  if (!value || value.length > 8192 || !URL.canParse(value)) return undefined
  const { protocol } = new URL(value)
  return protocol === 'https:' || protocol === 'http:' ? value : undefined
}

export function count(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function torrentInfoHash(value: string): string | null {
  const hash = value.trim().toUpperCase()
  if (/^[0-9A-F]{40}$/.test(hash)) return hash.toLowerCase()
  if (!/^[A-Z2-7]{32}$/.test(hash)) return null

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let buffer = 0
  let hex = ''
  for (const digit of hash) {
    buffer = (buffer << 5) | alphabet.indexOf(digit)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      hex += ((buffer >>> bits) & 0xff).toString(16).padStart(2, '0')
    }
  }
  return hex
}

export function torrentMagnet(infoHash: string, title: string): string {
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}`
}

export function releaseDate(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}
