import { type createDb, rowsPerStatement } from '@server/db/client'
import { jfMediaItemExternalIds, jfMediaItems } from '@server/db/schema'
import { isCanonicalAirMetaId } from '@shared/media-key'
import { and, Column, eq, getTableName, inArray, is, isNull, type SQL, sql } from 'drizzle-orm'
import { PROVIDERS } from '../domain/item-keys'

export type Db = ReturnType<typeof createDb>

export const IDS_PER_STATEMENT = rowsPerStatement(1, 20)

export function chunks<T>(values: readonly T[], size = IDS_PER_STATEMENT): T[][] {
  const out: T[][] = []
  for (let start = 0; start < values.length; start += size) out.push(values.slice(start, start + size))
  return out
}

export const liveItem = isNull(jfMediaItems.deletedAt)

function qualified(column: Column | SQL): SQL {
  if (!is(column, Column)) return sql`${column}`
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`
}

const ids = sql.raw('"xid"')
const idsFrom = sql`${jfMediaItemExternalIds} as ${ids}`

export function externalIdOf(itemId: Column | SQL, provider: string) {
  return sql<
    string | null
  >`(select ${ids}."external_id" from ${idsFrom} where ${ids}."item_id" = ${qualified(itemId)} and ${ids}."provider" = ${provider} and ${ids}."deleted_at" is null limit 1)`
}

export function tmdbIdOf(itemId: Column | SQL) {
  return sql<
    number | null
  >`(select cast(${ids}."external_id" as integer) from ${idsFrom} where ${ids}."item_id" = ${qualified(itemId)} and ${ids}."provider" in (${PROVIDERS.tmdbMovie}, ${PROVIDERS.tmdbTv}) and ${ids}."deleted_at" is null limit 1)`.mapWith(
    (value: unknown) => (value === null ? null : Number(value)),
  )
}

export function lookupProviders(provider: string, ids: readonly string[]): string[] {
  return provider.startsWith('airmeta-') && ids.some((id) => !isCanonicalAirMetaId(id))
    ? [provider, `legacy-${provider}`]
    : [provider]
}

export async function itemsByExternalIds(
  db: Db,
  provider: string,
  externalIds: readonly string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  for (const chunk of chunks([...new Set(externalIds)])) {
    const rows = await db
      .select({ externalId: jfMediaItemExternalIds.externalId, itemId: jfMediaItemExternalIds.itemId })
      .from(jfMediaItemExternalIds)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaItemExternalIds.itemId))
      .where(
        and(
          inArray(jfMediaItemExternalIds.provider, lookupProviders(provider, chunk)),
          inArray(jfMediaItemExternalIds.externalId, chunk),
          isNull(jfMediaItemExternalIds.deletedAt),
          liveItem,
        ),
      )
    for (const row of rows) found.set(row.externalId, row.itemId)
  }
  return found
}

export async function itemByTmdbId(db: Db, kind: 'movie' | 'tv', tmdbId: number): Promise<string | null> {
  const found = await itemsByExternalIds(db, kind === 'movie' ? PROVIDERS.tmdbMovie : PROVIDERS.tmdbTv, [
    String(tmdbId),
  ])
  return found.get(String(tmdbId)) ?? null
}

export function iso(ms: number): string
export function iso(ms: number | null): string | null
export function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}
