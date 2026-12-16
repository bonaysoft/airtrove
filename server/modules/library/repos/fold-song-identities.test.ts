import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { expect, it } from 'vitest'

const migrations = new URL('../../../../migrations/', import.meta.url)
const FOLD = readdirSync(migrations).find((name) => name.endsWith('fold_song_identities_into_songs.sql')) as string

type Row = Record<string, SQLInputValue>

function before(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:')
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    if (file === FOLD) break
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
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

const one = (sqlite: DatabaseSync, sql: string, ...params: SQLInputValue[]) =>
  sqlite.prepare(sql).get(...params) as Record<string, unknown> | undefined
const all = (sqlite: DatabaseSync, sql: string, ...params: SQLInputValue[]) =>
  sqlite.prepare(sql).all(...params) as Record<string, unknown>[]

const item = (sqlite: DatabaseSync, id: string, row: Row = {}) =>
  seed(sqlite, 'jf_media_items', { id, type: 'Audio', title: id, ...row })
const ext = (sqlite: DatabaseSync, itemId: string, provider: string, externalId: string) =>
  seed(sqlite, 'jf_media_item_external_ids', {
    id: `${itemId}-${provider}`,
    item_id: itemId,
    provider,
    external_id: externalId,
  })
const identify = (sqlite: DatabaseSync, itemId: string, song: string, album: string) =>
  seed(sqlite, 'song_identities', {
    id: `identity-${itemId}`,
    item_id: itemId,
    song_key: `airmeta:song:${song}`,
    album_key: `airmeta:album:${album}`,
  })

it('keeps the songs, order, held state, requests and favorites of every playlist when song identities fold into songs [spec: music/playlists/kept-on-upgrade]', () => {
  const sqlite = before()
  using _close = { [Symbol.dispose]: () => sqlite.close() }

  item(sqlite, 'lib-album', { type: 'MusicAlbum', library_id: 'music-lib', added_at: 1 })
  ext(sqlite, 'lib-album', 'airmeta-album', 'ALB1')
  item(sqlite, 'S1', {
    library_id: 'music-lib',
    parent_id: 'lib-album',
    root_id: 'lib-album',
    index_number: 1,
    parent_index_number: 1,
    added_at: 1,
  })
  ext(sqlite, 'S1', 'airmeta-song', 'SNG1')
  seed(sqlite, 'jf_media_files', { id: 'file-S1', item_id: 'S1' })

  item(sqlite, 'plat-album', { type: 'MusicAlbum', title: 'NetEase album' })
  for (const [id, track] of [
    ['P1', 't1'],
    ['P2', 't2'],
    ['P3', 't3'],
    ['P4', 't4'],
  ] as const) {
    item(sqlite, id, { parent_id: 'plat-album', index_number: 1 + Number(track.slice(1)) })
    ext(sqlite, id, 'netease-track', track)
  }
  item(sqlite, 'plat-album-3', { type: 'MusicAlbum', title: 'Elsewhere' })
  sqlite.prepare("UPDATE jf_media_items SET parent_id = 'plat-album-3', index_number = 1 WHERE id = 'P3'").run()
  identify(sqlite, 'P1', 'SNG1', 'ALB1')
  identify(sqlite, 'P2', 'SNG2', 'ALB2')
  identify(sqlite, 'P3', 'SNG3', 'ALB1')

  seed(sqlite, 'jf_custom_lists', { id: 'list', kind: 'Playlist', source: 'manual', owner_user_id: 'u1', name: 'Mix' })
  for (const [position, id] of ['P4', 'P1', 'P2', 'P3'].entries()) {
    seed(sqlite, 'jf_custom_list_items', { id: `entry-${position}`, list_id: 'list', item_id: id, position })
  }
  seed(sqlite, 'jf_user_playback', {
    user_id: 'u1',
    item_id: 'P1',
    favorited_at: 100,
    play_count: 2,
    position_ticks: 0,
    is_played: 0,
  })
  seed(sqlite, 'jf_user_playback', {
    user_id: 'u1',
    item_id: 'S1',
    favorited_at: 300,
    play_count: 3,
    position_ticks: 0,
    is_played: 1,
  })
  seed(sqlite, 'requests', { id: 'r1', item_id: 'P1', status: 'pending', source_track_id: 'P1' })
  seed(sqlite, 'requests', { id: 'r2', item_id: 'S1', status: 'pending' })
  seed(sqlite, 'requests', { id: 'r3', item_id: 'P2', status: 'pending', source_track_id: 'P2' })

  sqlite.exec(readFileSync(new URL(FOLD, migrations), 'utf8'))

  const entries = all(
    sqlite,
    'SELECT item_id FROM jf_custom_list_items WHERE list_id = ? ORDER BY position',
    'list',
  ).map((r) => r.item_id)
  expect(entries[1]).toBe('S1')
  expect(entries).toHaveLength(4)
  expect(new Set(entries).size).toBe(4)
  expect(entries[0]).toBe('P4')
  expect(entries[2]).toBe('P2')
  expect(entries[3]).toBe('P3')
  expect(one(sqlite, "SELECT deleted_at FROM jf_media_items WHERE id = 'P1'")?.deleted_at).not.toBeNull()
  expect(
    all(
      sqlite,
      "SELECT provider, external_id FROM jf_media_item_external_ids WHERE item_id = 'S1' AND deleted_at IS NULL ORDER BY provider",
    ).map((r) => `${r.provider}:${r.external_id}`),
  ).toEqual(['airmeta-song:SNG1', 'netease-track:t1'])
  expect(one(sqlite, "SELECT added_at FROM jf_media_items WHERE id = 'S1'")?.added_at).toBe(1)
  expect(one(sqlite, "SELECT count(*) AS n FROM jf_media_files WHERE item_id = 'S1'")?.n).toBe(1)

  expect(
    one(
      sqlite,
      "SELECT favorited_at, play_count, is_played FROM jf_user_playback WHERE user_id = 'u1' AND item_id = 'S1'",
    ),
  ).toMatchObject({
    favorited_at: 100,
    play_count: 5,
    is_played: 1,
  })
  expect(one(sqlite, "SELECT count(*) AS n FROM jf_user_playback WHERE item_id = 'P1'")?.n).toBe(0)

  expect(all(sqlite, "SELECT id FROM requests WHERE item_id = 'S1' AND deleted_at IS NULL").length).toBe(1)
  expect(one(sqlite, "SELECT item_id, source_track_id FROM requests WHERE id = 'r3'")).toMatchObject({
    item_id: 'P2',
    source_track_id: 'P2',
  })

  expect(
    one(sqlite, "SELECT external_id FROM jf_media_item_external_ids WHERE item_id = 'P2' AND provider = 'airmeta-song'")
      ?.external_id,
  ).toBe('SNG2')
  const album = one(sqlite, "SELECT parent_id FROM jf_media_items WHERE id = 'P2'")?.parent_id as string
  expect(
    one(
      sqlite,
      "SELECT external_id FROM jf_media_item_external_ids WHERE item_id = ? AND provider = 'airmeta-album'",
      album,
    )?.external_id,
  ).toBe('ALB2')
  expect(one(sqlite, 'SELECT title FROM jf_media_items WHERE id = ?', album)?.title).toBe('NetEase album')
  expect(one(sqlite, "SELECT parent_id FROM jf_media_items WHERE id = 'P3'")?.parent_id).toBe('lib-album')
  expect(one(sqlite, "SELECT parent_id, deleted_at FROM jf_media_items WHERE id = 'P4'")).toMatchObject({
    parent_id: 'plat-album',
    deleted_at: null,
  })

  expect(
    one(
      sqlite,
      "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('song_identities', 'song_fold', 'song_fold_album')",
    )?.n,
  ).toBe(0)
})
