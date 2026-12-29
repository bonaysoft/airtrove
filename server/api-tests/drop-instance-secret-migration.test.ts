import { applyD1Migrations, env, reset } from 'cloudflare:test'
import { afterEach, expect, it } from 'vitest'

const REMAINING_KEYS = [
  'site_origin',
  'mail_from',
  'trakt_app',
  'stremio_live_stream_limit',
  'downloader_order',
  'storage_routing',
  'cookie_cloud_config',
  'cookie_cloud_sessions',
  'pause_limit_minutes',
  'metadata_busy_until',
  'item_sweep_after',
  'fulfilment_rules',
  'metadata_preferences',
  'subtitle_preferences',
  'subtitle_translation_key',
  'notification_routes',
  'cloud_registration',
  'cloud_registration_key',
  'license_certificate_image',
  'hash_cache',
] as const

const SEALED_KEYS = new Set([
  'trakt_app',
  'subtitle_translation_key',
  'cloud_registration_key',
  'cookie_cloud_config',
  'cookie_cloud_sessions',
])

const PLAIN_VALUES: Record<string, string> = {
  site_origin: '"https://old.example"',
  mail_from: 'not-json',
  stremio_live_stream_limit: '2',
  downloader_order: '[]',
  storage_routing: '{}',
  pause_limit_minutes: '30',
  metadata_busy_until: '0',
  item_sweep_after: '{"itemId":"tmdb:movie:1","createdAt":1}',
  fulfilment_rules: '{}',
  metadata_preferences: '{}',
  subtitle_preferences: '{}',
  notification_routes: '规则 "引号"\n第二行',
  cloud_registration: '{}',
  license_certificate_image: '{}',
  hash_cache: '{}',
}

interface SettingRow {
  key: string
  value: string | null
  value_encrypted: string | null
  created_at: number
  updated_at: number
  deleted_at: number | null
}

function remainingRows(): SettingRow[] {
  return REMAINING_KEYS.map((key, index) => {
    const createdAt = 1_700_000_000_000 + index * 1000
    const deletedAt = key === 'metadata_busy_until' || key === 'cookie_cloud_sessions' ? createdAt + 250 : null
    return SEALED_KEYS.has(key)
      ? {
          key,
          value: null,
          value_encrypted: `v1.sealed-${key}`,
          created_at: createdAt,
          updated_at: createdAt + 500,
          deleted_at: deletedAt,
        }
      : {
          key,
          value: PLAIN_VALUES[key],
          value_encrypted: null,
          created_at: createdAt,
          updated_at: createdAt + 500,
          deleted_at: deletedAt,
        }
  }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

function migrationIndex() {
  const index = env.TEST_MIGRATIONS.findIndex((m) => m.name.includes('drop_instance_secret_setting'))
  expect(index).toBeGreaterThan(0)
  return index
}

async function seed(rows: SettingRow[]) {
  const db = env.DB
  const insert = db.prepare(
    'INSERT INTO site_settings (key, value, value_encrypted, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  if (rows.length > 0) {
    await db.batch(
      rows.map((row) =>
        insert.bind(row.key, row.value, row.value_encrypted, row.created_at, row.updated_at, row.deleted_at),
      ),
    )
  }
}

async function rows() {
  return (await env.DB.prepare('SELECT * FROM site_settings ORDER BY key').all()).results
}

afterEach(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS))

it('[spec: instance/stored-secret-removed] an upgrade removes a live instance_secret row and keeps every other setting', async () => {
  const index = migrationIndex()
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))
  const before = remainingRows()
  await seed([
    ...before,
    {
      key: 'instance_secret',
      value: '"d1-era-secret-0123456789abcdef0123456789"',
      value_encrypted: null,
      created_at: 1_800_000_000_000,
      updated_at: 1_800_000_000_500,
      deleted_at: null,
    },
  ])
  expect((await rows()).length).toBe(21)

  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))

  const after = await rows()
  expect(after.some((row) => row.key === 'instance_secret')).toBe(false)
  expect(after).toEqual(before)
  expect(after.length).toBe(20)
})

it('an upgrade removes a tombstoned instance_secret row instead of keeping it', async () => {
  const index = migrationIndex()
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))
  const before = remainingRows()
  await seed([
    ...before,
    {
      key: 'instance_secret',
      value: '"d1-era-secret-old"',
      value_encrypted: null,
      created_at: 1_800_000_000_000,
      updated_at: 1_800_000_000_500,
      deleted_at: 1_800_000_000_250,
    },
  ])

  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))

  const after = await rows()
  expect(after.some((row) => row.key === 'instance_secret')).toBe(false)
  expect(after).toEqual(before)
  expect(after.length).toBe(20)
})

it('an upgrade keeps all 20 remaining settings unchanged when no instance_secret row exists', async () => {
  const index = migrationIndex()
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))
  const before = remainingRows()
  await seed(before)
  const seeded = await rows()
  expect(seeded).toEqual(before)

  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))

  expect(await rows()).toEqual(seeded)
})

it('an upgrade leaves an empty site_settings table empty', async () => {
  const index = migrationIndex()
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))

  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))

  expect(await rows()).toEqual([])
})

it('after the upgrade instance_secret is rejected by the CHECK and allowed settings still insert', async () => {
  const index = migrationIndex()
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index))
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(index, index + 1))
  const db = env.DB

  await expect(
    db
      .prepare(
        "INSERT INTO site_settings (key, value, created_at, updated_at) VALUES ('instance_secret', '\"secret\"', 1, 2)",
      )
      .run(),
  ).rejects.toThrow('CHECK')
  await expect(
    db
      .prepare(
        "INSERT INTO site_settings (key, value, value_encrypted, created_at, updated_at) VALUES ('site_origin', NULL, NULL, 1, 2)",
      )
      .run(),
  ).rejects.toThrow('CHECK')
  const inserted = await db
    .prepare(
      "INSERT INTO site_settings (key, value, created_at, updated_at) VALUES ('site_origin', '\"https://new.example\"', 1, 2)",
    )
    .run()
  expect(inserted.success).toBe(true)
  expect((await rows()).map((row) => row.key)).toEqual(['site_origin'])
})
