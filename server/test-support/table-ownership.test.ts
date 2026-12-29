import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import * as schema from '@server/db/schema'
import type { IConfiguration } from 'dependency-cruiser'
import { getTableName, isTable } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

const OWNERS: Record<string, string> = {
  site_settings: 'platform',
  jobs: 'platform',
  leases: 'platform',
  users: 'identity',
  sessions: 'identity',
  accounts: 'identity',
  verifications: 'identity',
  passkeys: 'identity',
  sign_in_lockouts: 'identity',
  app_passwords: 'identity',
  app_password_sessions: 'identity',
  user_settings: 'identity',
  user_invitations: 'identity',
  notification_channels: 'notifications',
  notification_channel_deliveries: 'notifications',
  inbox_messages: 'notifications',
  metadata_sources: 'metadata',
  storages: 'storage',
  storage_unidentified_files: 'library',
  media_file_revisions: 'library',
  media_item_artwork_checks: 'library',
  storage_scan_snapshots: 'library',
  storage_scan_snapshot_entries: 'library',
  fetched_subtitles: 'library',
  subtitle_searches: 'library',
  media_file_lyrics: 'library',
  book_annotations: 'shelf',
  jf_libraries: 'library',
  jf_media_items: 'library',
  jf_media_item_external_ids: 'library',
  jf_media_files: 'library',
  jf_media_subtitles: 'library',
  jf_plugins: 'library',
  jf_user_playback: 'shelf',
  jf_playback_history: 'shelf',
  jf_user_preferences: 'shelf',
  jf_custom_lists: 'shelf',
  jf_custom_list_items: 'shelf',
  indexers: 'acquisition',
  indexer_checks: 'acquisition',
  release_searches: 'acquisition',
  release_refusals: 'acquisition',
  downloaders: 'acquisition',
  downloader_nodes: 'acquisition',
  downloader_join_codes: 'acquisition',
  downloads: 'acquisition',
  download_uploads: 'acquisition',
  share_transfers: 'acquisition',
  hosted_download_usages: 'acquisition',
  requests: 'requests',
  subscriptions: 'subscriptions',
  subscription_items: 'subscriptions',
  film_match_corrections: 'subscriptions',
  connectors: 'subscriptions',
  connector_login_attempts: 'subscriptions',
}

const root = path.join(import.meta.dirname, '..')
const modulesDir = path.join(root, 'modules')
const MODULES = readdirSync(modulesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

function usesOf(): Record<string, string[]> {
  const config = createRequire(import.meta.url)('../../.dependency-cruiser.cjs') as IConfiguration
  return Object.fromEntries(
    MODULES.map((name) => {
      const rule = config.forbidden?.find((candidate) => candidate.name === `module-${name}-uses-only-its-modules`)
      const forbidden =
        /\(([^)]*)\)/u.exec([rule && 'to' in rule ? (rule.to.path ?? '') : ''].flat().join(''))?.[1]?.split('|') ?? []
      return [name, MODULES.filter((other) => other !== name && !forbidden.includes(other))]
    }),
  )
}

const TABLES = new Map<string, string>(
  Object.entries(schema).flatMap(([name, value]) => (isTable(value) ? [[name, getTableName(value)] as const] : [])),
)

function accessOf(source: string) {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
  const reads = new Set<string>()
  const writes = new Set<string>()
  for (const match of code.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+'@server\/db\/schema'/gu)) {
    if (match[1]) continue
    for (const spec of (match[2] ?? '').split(',')) {
      const [name, typeOnly] = [spec.replace(/^\s*type\s+/u, '').trim(), /^\s*type\s/u.test(spec)]
      const table = TABLES.get(name.split(/\s+as\s+/u)[0] ?? '')
      if (table && !typeOnly) reads.add(table)
    }
  }
  for (const match of code.matchAll(/\.(insert|update|delete)\(\s*(\w+)\s*\)/gu)) {
    const table = TABLES.get(match[2] ?? '')
    if (table) writes.add(table)
  }
  for (const table of TABLES.values()) {
    const named = `[\`"]?${table}\\b`
    if (new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+${named}`, 'u').test(code)) writes.add(table)
    if (new RegExp(`\\b(FROM|JOIN)\\s+${named}`, 'u').test(code)) reads.add(table)
  }
  for (const table of writes) reads.add(table)
  return { reads, writes }
}

function repoFiles() {
  return MODULES.flatMap((module) => {
    const dir = path.join(modulesDir, module, 'repos')
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    return names
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => ({ module, file: `${module}/repos/${name}`, source: readFileSync(path.join(dir, name), 'utf8') }))
  })
}

function breaches() {
  const uses = usesOf()
  const found: string[] = []
  for (const { module, file, source } of repoFiles()) {
    const { reads, writes } = accessOf(source)
    for (const table of reads) {
      const owner = OWNERS[table]
      if (owner !== module && !uses[module]?.includes(owner ?? '')) found.push(`${file} read ${table}`)
    }
    for (const table of writes) {
      if (OWNERS[table] !== module) found.push(`${file} write ${table}`)
    }
  }
  return found.sort()
}

describe('table ownership (ADR 0025, decision 8)', () => {
  it('knows the owner of every table in the schema', () => {
    expect([...TABLES.values()].filter((table) => !OWNERS[table]).sort()).toEqual([])
    expect(Object.keys(OWNERS).filter((table) => ![...TABLES.values()].includes(table))).toEqual([])
    for (const owner of new Set(Object.values(OWNERS))) expect(MODULES).toContain(owner)
  })

  it('lets a repo read only the tables of its module and the modules it uses, and write only its own, with no exception', () => {
    expect(breaches()).toEqual([])
  })

  it('finds reads and writes through imports, drizzle and raw SQL', () => {
    const { reads, writes } = accessOf(`
      import { downloads, type DownloadRow } from '@server/db/schema'
      import type { requests } from '@server/db/schema'
      // FROM storages in a comment is not a read
      db.update(downloads)
      env.DB.prepare('INSERT INTO jobs (id) SELECT id FROM leases')
    `)
    expect([...reads].sort()).toEqual(['downloads', 'jobs', 'leases'])
    expect([...writes].sort()).toEqual(['downloads', 'jobs'])
  })
})
