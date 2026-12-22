import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { edgeCoverUrl } from './airmeta-covers'
import { AIRMETA_ORIGIN } from './airmeta-transport'

const migrations = new URL('../../../../migrations/', import.meta.url)
const MIGRATION = readdirSync(migrations).find((name) => name.endsWith('map_stored_archive_covers.sql')) as string
const R = 'b1166de6-e0ff-4a8e-b657-5889710e6736'
const A = 'https://coverartarchive.org/'
const E = 'https://airmeta.tftt.cc/api/music/covers/'

type Row = Record<string, SQLInputValue>

function baseDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:')
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    if (file === MIGRATION) break
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  sqlite.enableDefensive(false)
  sqlite.exec('PRAGMA writable_schema = ON')
  sqlite
    .prepare(
      "UPDATE sqlite_schema SET sql = replace(sql, '`details` text NOT NULL', '`details` text') WHERE name = 'jf_media_items'",
    )
    .run()
  sqlite.exec('PRAGMA writable_schema = RESET')
  return sqlite
}

type SerializableDatabase = DatabaseSync & {
  serialize(): Uint8Array
  deserialize(data: Uint8Array): void
}

let template: Uint8Array

beforeAll(() => {
  const base = baseDatabase() as SerializableDatabase
  template = base.serialize()
  base.close()
})

function legacyDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:') as SerializableDatabase
  sqlite.deserialize(template)
  sqlite.exec('PRAGMA foreign_keys = OFF')
  return sqlite
}

function seed(sqlite: DatabaseSync, table: string, row: Row) {
  const columns = sqlite.prepare(`PRAGMA table_info(\`${table}\`)`).all() as {
    name: string
    type: string
    notnull: number
    dflt_value: unknown
  }[]
  const full: Row = { ...row }
  for (const column of columns) {
    if (column.name in full || !column.notnull || column.dflt_value !== null) continue
    full[column.name] = column.type.toUpperCase() === 'TEXT' ? column.name : 1
  }
  const names = Object.keys(full)
  sqlite
    .prepare(
      `INSERT INTO \`${table}\` (${names.map((n) => `\`${n}\``).join(',')}) VALUES (${names.map(() => '?').join(',')})`,
    )
    .run(...Object.values(full))
}

const all = (sqlite: DatabaseSync, sql: string, ...params: SQLInputValue[]) =>
  sqlite.prepare(sql).all(...params) as Record<string, unknown>[]

const snapshot = (sqlite: DatabaseSync) =>
  all(sqlite, 'SELECT * FROM jf_media_items ORDER BY id').map((row) => ({ ...row }))

const item = (sqlite: DatabaseSync, id: string, row: Row = {}) =>
  seed(sqlite, 'jf_media_items', {
    id,
    type: 'MusicAlbum',
    title: id,
    sort_title: id,
    details: '{}',
    created_at: 1000,
    updated_at: 1000,
    ...row,
  })

const poster = (url: string) => JSON.stringify({ posterPath: url })

function migrate(sqlite: DatabaseSync) {
  sqlite.exec(readFileSync(new URL(MIGRATION, migrations), 'utf8'))
}

const MAPPED = [
  `release/${R}/front`,
  `release-group/${R}/front`,
  `release-group/${R}/front-250`,
  `release/${R}/front-500`,
  `release/${R}/back-1200`,
  `release-group/${R}/back`,
  `release/${R}/43287476628.jpg`,
  `release/${R}/43287476628-250.jpg`,
  `release/${R}/43287476628-500.jpg`,
  `release/${R}/43287476628-1200.jpg`,
  `release/${R.toUpperCase()}/front`,
]

const UNTOUCHED = [
  `${A}release/${R}`,
  `${A}release/${R}/`,
  `${A}release/${R}/front-100`,
  `${A}release/${R}/front-500.jpg`,
  `${A}release-group/${R}/front-500.jpg`,
  `${A}release-group/${R}/43287476628.jpg`,
  `${A}release/${R}/.jpg`,
  `${A}release/${R}/-500.jpg`,
  `${A}release/${R}/12a.jpg`,
  `${A}release/${R}/12-100.jpg`,
  `${A}release/${R}/front/x`,
  `${A}release/${R}/front?x=1`,
  `${A}release-group/kid-a/front-250`,
  `${A}release/b1166de6-e0ff-4a8e-b657-5889710e673g/front`,
  `${A}release/b1166de6e-0ff-4a8e-b657-5889710e6736/front`,
  `${A}artist/${R}/front`,
  `http://coverartarchive.org/release/${R}/front`,
  `https://coverartarchive.org.example/release/${R}/front`,
  'https://p1.music.126.net/a.jpg',
  `${E}release/${R}/front`,
  'https://airmeta.tftt.cc/api/music/albums/x/cover',
]

const ALL_URLS = [...MAPPED.map((path) => `${A}${path}`), ...UNTOUCHED]

describe('stored covers from the edge [spec: music/library/stored-covers-from-the-edge]', () => {
  describe('an upgrade maps stored Cover Art Archive images and leaves every other address alone', () => {
    let sqlite: DatabaseSync
    const beforeRows = new Map<string, Record<string, unknown>>()
    const afterRows = new Map<string, Record<string, unknown>>()

    beforeAll(() => {
      sqlite = legacyDatabase()
      ALL_URLS.forEach((url, index) => {
        item(sqlite, `row-${String(index).padStart(2, '0')}`, {
          details: poster(url),
          updated_at: 1000,
        })
      })
      for (const row of snapshot(sqlite)) beforeRows.set(row.id as string, row)
      migrate(sqlite)
      for (const row of snapshot(sqlite)) afterRows.set(row.id as string, row)
    })
    afterAll(() => sqlite.close())

    const rowOf = (url: string) => {
      const index = ALL_URLS.indexOf(url)
      return `row-${String(index).padStart(2, '0')}`
    }
    const posterOf = (id: string) =>
      JSON.parse((afterRows.get(id)?.details as string) ?? '{}').posterPath as string | undefined

    it.each(MAPPED)('maps %s to AirMeta’s edge', (path) => {
      expect(posterOf(rowOf(`${A}${path}`))).toBe(`${E}${path}`)
    })

    it.each(UNTOUCHED)('leaves %s exactly as it was', (url) => {
      const id = rowOf(url)
      expect(afterRows.get(id)).toEqual(beforeRows.get(id))
    })

    it.each(ALL_URLS)('agrees with edgeCoverUrl for %s', (url) => {
      expect(posterOf(rowOf(url))).toBe(edgeCoverUrl(url, AIRMETA_ORIGIN))
    })
  })

  it('leaves unusual rows byte for byte and does not throw', () => {
    const sqlite = legacyDatabase()
    using _close = { [Symbol.dispose]: () => sqlite.close() }

    item(sqlite, 'null-details', { details: null })
    item(sqlite, 'empty-details', { details: '{}' })
    item(sqlite, 'null-poster', { details: JSON.stringify({ posterPath: null }) })
    item(sqlite, 'number-poster', { details: JSON.stringify({ posterPath: 42 }) })
    item(sqlite, 'object-poster', {
      details: JSON.stringify({ posterPath: { url: `${A}release/${R}/front` } }),
    })
    item(sqlite, 'malformed', { details: `{"posterPath":"${A}release/${R}/front"` })
    item(sqlite, 'other-key', {
      details: JSON.stringify({
        overview: `${A}release/${R}/front`,
        posterPath: 'https://covers.example/album.jpg',
      }),
    })

    const beforeRun = snapshot(sqlite)
    migrate(sqlite)
    expect(snapshot(sqlite)).toEqual(beforeRun)
  })

  it('maps every item type and a deleted row, keeping other details and metadata', () => {
    const sqlite = legacyDatabase()
    using _close = { [Symbol.dispose]: () => sqlite.close() }

    const details = {
      genres: ['hard rock'],
      creators: ['Twins', '无限'],
      posterPath: `${A}release/${R}/front`,
    }
    for (const [id, row] of [
      ['audio', { type: 'Audio' }],
      ['album', { type: 'MusicAlbum' }],
      ['deleted', { type: 'MusicAlbum', deleted_at: 500 }],
    ] as const) {
      item(sqlite, id, {
        ...row,
        title: `Title ${id}`,
        sort_title: `Sort ${id}`,
        details: JSON.stringify(details),
        added_at: 10,
        refreshed_at: 20,
        updated_at: 1,
      })
    }

    migrate(sqlite)

    for (const id of ['audio', 'album', 'deleted']) {
      const row = snapshot(sqlite).find((candidate) => candidate.id === id) as Record<string, unknown>
      expect(JSON.parse(row.details as string)).toEqual({
        ...details,
        posterPath: `${E}release/${R}/front`,
      })
      expect(row).toMatchObject({
        title: `Title ${id}`,
        added_at: 10,
        refreshed_at: 20,
        deleted_at: id === 'deleted' ? 500 : null,
      })
      expect(row.type).toBe(id === 'audio' ? 'Audio' : 'MusicAlbum')
      expect(row.updated_at as number).toBeGreaterThan(1)
    }
  })

  it('changes nothing when the migration runs a second time', () => {
    const sqlite = legacyDatabase()
    using _close = { [Symbol.dispose]: () => sqlite.close() }

    item(sqlite, 'mapped', { details: poster(`${A}release/${R}/front-500`) })
    item(sqlite, 'untouched', { details: poster(`${A}release/${R}/front-500.jpg`) })
    item(sqlite, 'malformed', { details: `{"posterPath":"${A}release/${R}/front"` })

    migrate(sqlite)
    sqlite.exec('UPDATE jf_media_items SET updated_at = 1234567890')
    const afterFirst = snapshot(sqlite)
    migrate(sqlite)
    expect(snapshot(sqlite)).toEqual(afterFirst)
  })
})
