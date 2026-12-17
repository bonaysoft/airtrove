import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems } from '@server/db/schema'
import { airMetaKey } from '@shared/media-key'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { expect, it } from 'vitest'
import { PROVIDERS, platformSongKey } from '../domain/item-keys'
import type { SongInput } from '../ports'
import { createLibraryCatalog } from './catalog'
import type { Db } from './jf'
import { createSongsRepo } from './songs'

const SONG = 'mb-00000000-0000-4000-8000-000000000001'
const OTHER = 'mb-00000000-0000-4000-8000-000000000002'
const ALBUM = 'mb-00000000-0000-4000-8000-000000000003'
const identity = (song: string) => ({ songKey: airMetaKey('song', song), albumKey: airMetaKey('album', ALBUM) })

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

const netease = (externalId: string, overrides: Partial<SongInput> = {}): SongInput => ({
  provider: 'netease',
  externalId,
  title: `NetEase ${externalId}`,
  artists: ['Artist'],
  coverUrl: null,
  durationMs: 180_000,
  album: {
    externalId: 'album-1',
    title: 'NetEase album',
    artists: ['Artist'],
    releaseDate: null,
    coverUrl: null,
    discNumber: 1,
    trackNumber: Number(externalId),
    refreshed: true,
  },
  ...overrides,
})

const live = (db: Db, itemId: string) =>
  db
    .select()
    .from(jfMediaItems)
    .where(and(eq(jfMediaItems.id, itemId), isNull(jfMediaItems.deletedAt)))

async function idsOf(db: Db, itemId: string) {
  const rows = await db
    .select()
    .from(jfMediaItemExternalIds)
    .where(and(eq(jfMediaItemExternalIds.itemId, itemId), isNull(jfMediaItemExternalIds.deletedAt)))
  return rows.map((row) => `${row.provider}:${row.externalId}`).sort()
}

it('makes the synced song the AirMeta song, found by either id, and keeps it when synced again [spec: music/playlists/one-song]', async () => {
  using database = migrated()
  const songs = createSongsRepo(database.db)
  const [itemId] = await songs.record([netease('1')])
  expect(await songs.get(itemId as string)).toMatchObject({
    mediaKey: 'netease:track:1',
    source: { provider: 'netease', externalId: '1', mediaKey: 'netease:track:1' },
    identity: { status: 'pending', songKey: null, albumKey: null },
  })

  expect(await songs.identify(itemId as string, identity(SONG), 1)).toEqual({
    itemId,
    mergedFrom: null,
  })
  const identified = await songs.get(itemId as string)
  expect(identified).toMatchObject({
    id: itemId,
    mediaKey: airMetaKey('song', SONG),
    source: { provider: 'netease', externalId: '1', mediaKey: 'netease:track:1' },
    identity: { status: 'matched', songKey: airMetaKey('song', SONG), albumKey: airMetaKey('album', ALBUM) },
  })
  expect(await idsOf(database.db, itemId as string)).toEqual([`airmeta-song:${SONG}`, 'netease-track:1'])
  expect((await songs.findByMediaKey(airMetaKey('song', SONG)))?.id).toBe(itemId)
  expect(await songs.findByMediaKey('netease:track:1')).toMatchObject({
    id: itemId,
    mediaKey: airMetaKey('song', SONG),
  })

  const items = () => database.sqlite.prepare("select count(*) as n from jf_media_items where type = 'Audio'").get()
  const before = items()
  expect(await songs.record([netease('1', { title: 'Renamed on NetEase' })])).toEqual([itemId])
  expect(items()).toEqual(before)
  expect(await songs.get(itemId as string)).toMatchObject({
    title: 'NetEase 1',
    album: { provider: 'airmeta', title: 'NetEase album' },
  })

  expect(await songs.identify(itemId as string, identity(SONG), 2)).toEqual({ itemId, mergedFrom: null })
  expect(items()).toEqual(before)
})

it('folds a synced song into the item that already is the AirMeta song, and syncs onto it [spec: music/playlists/one-song]', async () => {
  using database = migrated()
  const { db, sqlite } = database
  const songs = createSongsRepo(db)
  const lifecycle = { createdAt: 1, updatedAt: 1 }
  await db.insert(jfMediaItems).values({
    id: 'library-song',
    type: 'Audio',
    title: 'Held song',
    sortTitle: 'held song',
    details: {},
    addedAt: 5,
    ...lifecycle,
  })
  await db
    .insert(jfMediaItemExternalIds)
    .values({ id: 'x1', itemId: 'library-song', provider: PROVIDERS.airmetaSong, externalId: SONG, ...lifecycle })

  const [itemId] = await songs.record([netease('1')])
  expect((await songs.get(itemId as string))?.held).toBe(false)
  expect(await songs.identify(itemId as string, identity(SONG), 3)).toEqual({
    itemId: 'library-song',
    mergedFrom: itemId,
  })
  expect(await live(db, itemId as string)).toEqual([])
  expect(await idsOf(db, 'library-song')).toEqual([`airmeta-song:${SONG}`, 'netease-track:1'])

  const song = await songs.findByMediaKey('netease:track:1')
  expect(song).toMatchObject({
    id: 'library-song',
    mediaKey: airMetaKey('song', SONG),
    title: 'Held song',
    held: true,
    source: { provider: 'netease', externalId: '1' },
  })
  expect(await songs.get('library-song')).toMatchObject({ held: true })

  const items = () => sqlite.prepare('select count(*) as n from jf_media_items where deleted_at is null').get()
  const before = items()
  expect(await songs.record([netease('1')])).toEqual(['library-song'])
  expect(items()).toEqual(before)
  expect(await songs.get('library-song')).toMatchObject({ title: 'Held song', held: true })
})

it('folds a second platform track of one song into the first, which keeps both as aliases [spec: music/playlists/one-song]', async () => {
  using database = migrated()
  const songs = createSongsRepo(database.db)
  const [first, second, other] = await songs.record([netease('1'), netease('2'), netease('3')])
  await songs.identify(first as string, identity(SONG), 1)
  expect(await songs.identify(second as string, identity(SONG), 2)).toEqual({ itemId: first, mergedFrom: second })
  await songs.identify(other as string, identity(OTHER), 3)

  expect(await idsOf(database.db, first as string)).toEqual([
    `airmeta-song:${SONG}`,
    'netease-track:1',
    'netease-track:2',
  ])
  expect(await songs.findByMediaKey('netease:track:2')).toMatchObject({
    id: first,
    mediaKey: airMetaKey('song', SONG),
    source: { externalId: '2' },
  })
  expect(await songs.list([first as string], 'netease')).toMatchObject([{ source: { externalId: '1' } }])
  const [firstSong, otherSong] = [await songs.get(first as string), await songs.get(other as string)]
  expect(otherSong?.album?.id).toBe(firstSong?.album?.id)
  expect(await songs.get(second as string)).toBeNull()
})

it('keeps a filed song visible when a synced track merges into an unheld AirMeta song [spec: music/playlists/one-song]', async () => {
  using database = migrated()
  const { db } = database
  const songs = createSongsRepo(db)
  const library = createLibraryCatalog(db)
  const [holder, synced] = await songs.record([netease('1'), netease('2')])
  await songs.identify(holder as string, identity(SONG), 1)
  expect(await songs.get(holder as string)).toMatchObject({ held: false })

  const file = await library.file(
    { collection: 'music', items: [{ key: platformSongKey('netease', '2') }] },
    { storageId: 'drive', key: 'file-1', path: 'Artist/Album/Song.flac', name: 'Song.flac', sizeBytes: 123 },
  )
  expect(file.itemId).toBe(synced)

  await songs.identify(synced as string, identity(SONG), 2)

  expect(await library.getFile(file.id)).toEqual({ ...file, itemId: holder, updatedAt: 2 })
  expect(await songs.get(holder as string)).toMatchObject({ held: true })
  expect(await songs.get(synced as string)).toBeNull()
})

it('keeps the surviving file for a shared path within one storage [spec: music/playlists/one-song]', async () => {
  using database = migrated()
  const { db } = database
  const songs = createSongsRepo(db)
  const library = createLibraryCatalog(db)
  const [holder, synced] = await songs.record([netease('1'), netease('2')])
  await songs.identify(holder as string, identity(SONG), 1)
  const place = (trackId: string, storageId: string, key: string) =>
    library.file(
      { collection: 'music', items: [{ key: platformSongKey('netease', trackId) }] },
      { storageId, key, path: 'Artist/Album/Song.flac', name: 'Song.flac', sizeBytes: 123 },
    )
  const kept = await place('1', 'drive', 'file-1')
  const duplicate = await place('2', 'drive', 'file-2')
  const otherStorage = await place('2', 'backup', 'file-3')
  expect(kept.itemId).toBe(holder)
  expect(duplicate.itemId).toBe(synced)

  await songs.identify(synced as string, identity(SONG), 2)

  expect(await library.getFile(kept.id)).toEqual(kept)
  expect(await library.getFile(otherStorage.id)).toEqual({ ...otherStorage, itemId: holder, updatedAt: 2 })
  const [retired] = await db.select().from(jfMediaFiles).where(eq(jfMediaFiles.id, duplicate.id))
  expect(retired).toMatchObject({ itemId: holder, deletedAt: 2 })
})
