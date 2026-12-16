import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import type { CatalogItemType, LibraryCollection } from '@server/modules/library'
import { describeRequest, requestedItem } from '@server/modules/requests'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { testLibrary } from './library-fixtures'

const COLLECTIONS: Partial<Record<CatalogItemType, LibraryCollection>> = {
  Movie: 'movies',
  MusicAlbum: 'music',
  Audio: 'music',
  Book: 'books',
  AudioBook: 'books',
}

export async function requestedItemId(mediaKey: string, title: string, posterUrl?: string): Promise<string> {
  const named = requestedItem(testMediaKinds.request, { mediaKey })
  const collection = named ? COLLECTIONS[named.key.type] : undefined
  if (!named || !collection) throw new Error(`No request fixture for ${mediaKey}`)
  const card = { title, ...(posterUrl ? { details: { posterPath: posterUrl } } : {}) }
  const ids = await testLibrary().libraryCatalog.describe({ collection, items: [{ key: named.key, card }] })
  return ids.at(-1) as string
}

export function insertRequest(input: {
  id: string
  userId: string
  itemId: string
  status: 'pending' | 'approved' | 'completed' | 'rejected'
  subscriptionId?: string | null
  nextSearchAt?: number | null
  at?: number
}): D1PreparedStatement {
  const at = input.at ?? Date.now()
  return env.DB.prepare(
    `INSERT INTO requests (id, requested_by_user_id, item_id, status, subscription_id, next_search_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.id,
    input.userId,
    input.itemId,
    input.status,
    input.subscriptionId ?? null,
    input.nextSearchAt ?? null,
    at,
    at,
  )
}

export async function describeRequests(runEnv: Cloudflare.Env = env) {
  const deps = createDeps(runEnv as Parameters<typeof createDeps>[0])
  const { results } = await env.DB.prepare(
    'SELECT id FROM requests WHERE item_id IS NULL AND deleted_at IS NULL ORDER BY created_at',
  ).all<{ id: string }>()
  for (const { id } of results) {
    const request = await deps.requestsRepo.get(id)
    if (request) await describeRequest(deps, request, Date.now())
  }
}
