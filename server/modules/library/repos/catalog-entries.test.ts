import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { expect, it } from 'vitest'
import { createCatalogEntries } from './catalog-entries'
import type { Db } from './jf'

function migrated() {
  const sqlite = new DatabaseSync(':memory:')
  const migrations = new URL('../../../../migrations/', import.meta.url)
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  const run = async (sql: string, params: unknown[], method: string) => {
    const statement = sqlite.prepare(sql)
    if (method === 'run') {
      statement.run(...(params as SQLInputValue[]))
      return { rows: [] as unknown[] }
    }
    statement.setReturnArrays(true)
    return { rows: statement.all(...(params as SQLInputValue[])) as unknown[] }
  }
  const db = drizzle(run as never, async (queries) => {
    const results: { rows: unknown[] }[] = []
    for (const q of queries) results.push(await run(q.sql, q.params, q.method))
    return results as never
  }) as unknown as Db
  return { sqlite, db, [Symbol.dispose]: () => sqlite.close() }
}

function item(sqlite: DatabaseSync, id: string, type: string, parentId: string | null, details: object) {
  sqlite
    .prepare(
      'INSERT INTO jf_media_items (id, type, parent_id, title, sort_title, details, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)',
    )
    .run(id, type, parentId, id, id, JSON.stringify(details))
}

it('shows a library song with its album’s cover when the song has none of its own [spec: playlists/music-entries]', async () => {
  using store = migrated()
  item(store.sqlite, 'album', 'MusicAlbum', null, { posterPath: 'https://covers.example/album.jpg' })
  item(store.sqlite, 'filed', 'Audio', 'album', {})
  item(store.sqlite, 'synced', 'Audio', 'album', { posterPath: 'https://covers.example/own.jpg' })

  const entries = await createCatalogEntries(store.db).of(['filed', 'synced'])

  expect(entries.get('filed')?.posterPath).toBe('https://covers.example/album.jpg')
  expect(entries.get('synced')?.posterPath).toBe('https://covers.example/own.jpg')
})
