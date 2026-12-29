import { env } from 'cloudflare:test'
import * as schema from '@server/db/schema'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'

const OWN_TABLES = [
  'site_settings',
  'jobs',
  'leases',
  'users',
  'sessions',
  'accounts',
  'verifications',
  'passkeys',
  'sign_in_lockouts',
  'app_passwords',
  'app_password_sessions',
  'user_settings',
  'user_invitations',
  'metadata_sources',
  'storages',
  'storage_unidentified_files',
  'media_file_revisions',
  'storage_scan_snapshots',
  'storage_scan_snapshot_entries',
  'fetched_subtitles',
  'subtitle_searches',
  'media_file_lyrics',
  'media_item_artwork_checks',
  'book_annotations',
  'indexers',
  'indexer_checks',
  'release_searches',
  'release_refusals',
  'downloaders',
  'downloader_nodes',
  'downloader_join_codes',
  'downloads',
  'download_uploads',
  'share_transfers',
  'hosted_download_usages',
  'requests',
  'subscriptions',
  'subscription_items',
  'film_match_corrections',
  'connectors',
  'connector_login_attempts',
  'notification_channels',
  'notification_channel_deliveries',
  'inbox_messages',
]

const LIBRARY_TABLES = new Set(['users', 'sessions', 'accounts', 'verifications', 'passkeys'])

const drizzleTables = Object.values(schema)
  .filter((value) => value instanceof SQLiteTable)
  .map((table) => getTableConfig(table as SQLiteTable))

async function liveTables(): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
  ).all<{ name: string }>()
  return rows.results.map((row) => row.name)
}

describe('the schema the baseline creates', () => {
  it('has exactly the tables ADR 0024 gives Airtrove, beside the jf_ tables of airfin-core', async () => {
    const own = (await liveTables()).filter((name) => !name.startsWith('jf_'))
    expect(own.sort()).toEqual([...OWN_TABLES].sort())
  })

  it('gives every table Airtrove designs created_at, updated_at and deleted_at', async () => {
    for (const name of OWN_TABLES.filter((table) => !LIBRARY_TABLES.has(table))) {
      const info = await env.DB.prepare(`PRAGMA table_info(${name})`).all<{ name: string; type: string }>()
      const columns = new Map(info.results.map((row) => [row.name, row.type]))
      for (const column of ['created_at', 'updated_at', 'deleted_at']) {
        expect(columns.get(column), `${name}.${column}`).toBe('INTEGER')
      }
    }
  })

  for (const config of drizzleTables) {
    it(`${config.name}: live D1 columns match the drizzle definition`, async () => {
      const expected = config.columns.map((column) => column.name).sort()
      const info = await env.DB.prepare(`PRAGMA table_info(${config.name})`).all<{ name: string }>()
      expect(info.results.map((row) => row.name).sort()).toEqual(expected)
    })
  }
})
