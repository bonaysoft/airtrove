import { applyD1Migrations, env, reset } from 'cloudflare:test'
import { resetLiveEventThrottle } from '@server/modules/acquisition'
import {
  resetMetadataCloudListings,
  resetMusicGenreGraphs,
  resetTmdbGenreLists,
  resetTmdbTitleCoreMemo,
} from '@server/modules/metadata'
import { beforeAll, beforeEach } from 'vitest'

let migratedTables: string[] = []

async function emptyBindingsAndMigrateOncePerFile() {
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'",
  ).all<{ name: string }>()
  migratedTables = results.map((row) => row.name)
}

async function deleteRowsAndIsolateCaches() {
  await env.DB.batch([
    env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
    ...migratedTables.map((table) => env.DB.prepare(`DELETE FROM "${table}"`)),
  ])
  resetMetadataCloudListings()
  resetMusicGenreGraphs()
  resetTmdbGenreLists()
  resetTmdbTitleCoreMemo()
  resetLiveEventThrottle()
}

beforeAll(emptyBindingsAndMigrateOncePerFile)
beforeEach(deleteRowsAndIsolateCaches)
