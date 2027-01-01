import { jfCustomLists, jfMediaItems } from '@server/db/schema'
import { MemoryCache, type PluginRegistry, TmdbClient } from '@tftt/airfin-core'
import { eq, gt, max, sql } from 'drizzle-orm'
import type { CollectionsRebuild } from '../ports'
import type { Db } from './jf'

const COLLECTION_PLUGINS = ['tmdb-boxsets', 'smart-collections'] as const

export function createCollectionsRebuild(db: Db, plugins: PluginRegistry, fetchFn?: typeof fetch): CollectionsRebuild {
  const cache = new MemoryCache()
  return {
    async reconcile(source, options) {
      if (options.onlyWhenChanged && !(await changedCatalog(db)).length) return false
      const tmdb = new TmdbClient({
        apiKey: source?.auth?.apiKey,
        baseUrl: source?.baseUrl,
        language: source?.language,
        cache,
        fetchFn,
      })
      for (const pluginId of COLLECTION_PLUGINS) await plugins.runPlugin(db, tmdb, pluginId)
      return true
    },
  }
}

export function changedCatalog(db: Db) {
  const rebuilt = db
    .select({ at: max(jfCustomLists.updatedAt) })
    .from(jfCustomLists)
    .where(eq(jfCustomLists.source, 'smart'))
  return db
    .select({ id: jfMediaItems.id })
    .from(jfMediaItems)
    .where(gt(jfMediaItems.updatedAt, sql`coalesce((${rebuilt}), 0)`))
    .limit(1)
}
