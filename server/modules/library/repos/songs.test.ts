import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems, storages } from '@server/db/schema'
import { airMetaKey } from '@shared/media-key'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { describe, expect, it } from 'vitest'
import { albumKey, albumTrackKey, PROVIDERS, platformSongKey } from '../domain/item-keys'
import type { SongInput } from '../ports'
import { joinSongsLeftByMovedFiles } from '../usecases/moved-songs'
import { keepSongOfMovedFile } from '../usecases/source-song-identity'
import { createLibraryCatalog } from './catalog'
import type { Db } from './jf'
import { createMusicLibraryRepo } from './music'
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

describe('a song found by one of its AirMeta aliases [spec: music/playlists/held-under-alias]', () => {
  const ALIAS = 'mb-00000000-0000-4000-8000-000000000004'
  const merged = (song: string, aliases: string[]) => ({ ...identity(song), songAliases: aliases })

  async function heldSong(db: Db, song: string) {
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
      .values({ id: 'x1', itemId: 'library-song', provider: PROVIDERS.airmetaSong, externalId: song, ...lifecycle })
  }

  it('joins a synced song under an alias to the held item that is the AirMeta song', async () => {
    using database = migrated()
    const songs = createSongsRepo(database.db)
    const [synced] = await songs.record([netease('1')])
    await songs.identify(synced as string, identity(ALIAS), 1)
    await heldSong(database.db, SONG)

    expect(await songs.identify(synced as string, merged(SONG, [ALIAS]), 2)).toEqual({
      itemId: 'library-song',
      mergedFrom: synced,
    })
    expect(await songs.get(synced as string)).toBeNull()
    expect(await idsOf(database.db, 'library-song')).toEqual([
      `airmeta-song:${SONG}`,
      `airmeta-song:${ALIAS}`,
      'netease-track:1',
    ])
    expect(await songs.findByMediaKey('netease:track:1')).toMatchObject({ id: 'library-song', held: true })
  })

  it('joins a synced song to the held item that is under one of its aliases', async () => {
    using database = migrated()
    const songs = createSongsRepo(database.db)
    const [synced] = await songs.record([netease('1')])
    await songs.identify(synced as string, identity(SONG), 1)
    await heldSong(database.db, ALIAS)

    expect(await songs.identify(synced as string, merged(SONG, [ALIAS]), 2)).toEqual({
      itemId: 'library-song',
      mergedFrom: synced,
    })
    expect((await songs.findByMediaKey(airMetaKey('song', SONG)))?.id).toBe('library-song')
    expect(await songs.findByMediaKey('netease:track:1')).toMatchObject({ id: 'library-song', held: true })
  })

  it('finds a song under an alias by the AirMeta id it answers as', async () => {
    using database = migrated()
    const songs = createSongsRepo(database.db)
    const [synced] = await songs.record([netease('1')])
    await songs.identify(synced as string, identity(ALIAS), 1)

    expect(await songs.identify(synced as string, merged(SONG, [ALIAS]), 2)).toEqual({
      itemId: synced,
      mergedFrom: null,
    })
    expect((await songs.findByMediaKey(airMetaKey('song', SONG)))?.id).toBe(synced)
  })

  it('keeps a song apart from an AirMeta song it is not an alias of', async () => {
    using database = migrated()
    const songs = createSongsRepo(database.db)
    const [synced] = await songs.record([netease('1')])
    await songs.identify(synced as string, identity(OTHER), 1)
    await heldSong(database.db, SONG)

    expect(await songs.identify(synced as string, merged(SONG, [ALIAS]), 2)).toEqual({
      itemId: synced,
      mergedFrom: null,
    })
    expect(await idsOf(database.db, synced as string)).toEqual([`airmeta-song:${OTHER}`, 'netease-track:1'])
  })
})

it('joins a song to the item a scan moves its file to, when AirMeta answers the two as one song [spec: music/playlists/held-under-alias]', async () => {
  const ALIAS = 'mb-00000000-0000-4000-8000-000000000004'
  using database = migrated()
  const { db } = database
  const songs = createSongsRepo(db)
  const library = createLibraryCatalog(db)
  const [synced] = await songs.record([netease('1')])
  await songs.identify(synced as string, identity(ALIAS), 1)
  const object = {
    storageId: 'drive',
    key: 'file-1',
    path: 'Artist/Album/Song.flac',
    name: 'Song.flac',
    sizeBytes: 123,
  }
  const requested = await library.file(
    { collection: 'music', items: [{ key: platformSongKey('netease', '1') }] },
    object,
  )
  expect(requested).not.toHaveProperty('movedFrom')

  const scanned = await library.file(
    {
      collection: 'music',
      items: [
        { key: albumKey(ALBUM), card: { title: 'Album', details: {} } },
        {
          key: albumTrackKey(ALBUM, 1, 1),
          indexNumber: 1,
          parentIndexNumber: 1,
          externalIds: [{ provider: PROVIDERS.airmetaSong, externalId: SONG }],
          card: { title: 'Song', details: {} },
        },
      ],
    },
    object,
  )
  expect(scanned).toMatchObject({ id: requested.id, movedFrom: synced })
  expect(await songs.get(synced as string)).toMatchObject({ held: false })

  const published: unknown[] = []
  const recording = async (id: string) => ({
    mediaKey: airMetaKey('song', SONG),
    idAliases: id === SONG ? [ALIAS] : [],
  })
  await keepSongOfMovedFile(
    {
      songsRepo: songs,
      events: { publish: async (event) => void published.push(event) },
      musicDetail: { recording } as never,
    },
    { fromItemId: synced as string, toItemId: scanned.itemId },
  )

  expect(published).toEqual([{ name: 'song.merged', payload: { fromItemId: synced, toItemId: scanned.itemId } }])
  expect(await songs.findByMediaKey('netease:track:1')).toMatchObject({ id: scanned.itemId, held: true })
})

it('joins each song an earlier scan left without its file to the song AirMeta answers it as, and leaves a different song [spec: library/join-moved-songs]', async () => {
  const ALIAS = 'mb-00000000-0000-4000-8000-000000000004'
  const DIFFERENT = 'mb-00000000-0000-4000-8000-000000000005'
  using database = migrated()
  const { db, sqlite } = database
  const songs = createSongsRepo(db)
  const library = createLibraryCatalog(db)
  const [same, apart] = await songs.record([netease('1'), netease('2')])
  await songs.identify(same as string, identity(ALIAS), 1)
  await songs.identify(apart as string, identity(DIFFERENT), 1)
  const moved = async (trackId: string, song: string, track: number) => {
    const object = {
      storageId: 'drive',
      key: `file-${trackId}`,
      path: `A/${trackId}.flac`,
      name: 'x.flac',
      sizeBytes: 1,
    }
    await library.file({ collection: 'music', items: [{ key: platformSongKey('netease', trackId) }] }, object)
    sqlite.prepare('update jf_media_files set created_at = 1 where remote_id = ?').run(object.key)
    const scanned = await library.file(
      {
        collection: 'music',
        items: [
          { key: albumKey(ALBUM), card: { title: 'Album', details: {} } },
          {
            key: albumTrackKey(ALBUM, 1, track),
            indexNumber: track,
            parentIndexNumber: 1,
            externalIds: [{ provider: PROVIDERS.airmetaSong, externalId: song }],
            card: { title: `Song ${track}`, details: {} },
          },
        ],
      },
      object,
    )
    return scanned.itemId
  }
  const holder = await moved('1', SONG, 1)
  await moved('2', OTHER, 2)
  expect(await songs.listHeldOnMovedFiles()).toHaveLength(2)

  const published: unknown[] = []
  const recording = async (id: string) => ({ mediaKey: airMetaKey('song', id), idAliases: id === SONG ? [ALIAS] : [] })
  const deps = {
    songsRepo: songs,
    events: { publish: async (event: unknown) => void published.push(event) },
    musicDetail: { recording } as never,
  }
  expect(await joinSongsLeftByMovedFiles(deps)).toEqual({ joined: 1 })

  expect(published).toEqual([{ name: 'song.merged', payload: { fromItemId: same, toItemId: holder } }])
  expect(await songs.findByMediaKey('netease:track:1')).toMatchObject({ id: holder, held: true })
  expect(await songs.get(apart as string)).toMatchObject({ held: false, mediaKey: airMetaKey('song', DIFFERENT) })
  expect(await joinSongsLeftByMovedFiles(deps)).toEqual({ joined: 0 })
})

describe('an unheld standalone recording of a held song [spec: library/join-moved-songs]', () => {
  const lifecycle = { createdAt: 1, updatedAt: 1 }

  const item = (db: Db, id: string, provider: string, addedAt: number | null) =>
    Promise.all([
      db.insert(jfMediaItems).values({
        id,
        type: 'Audio',
        title: id,
        sortTitle: id,
        details: {},
        addedAt,
        ...lifecycle,
      }),
      db.insert(jfMediaItemExternalIds).values({
        id: `x-${id}`,
        itemId: id,
        provider,
        externalId: SONG,
        ...lifecycle,
      }),
    ])

  it('joins an unheld standalone item into the held album track of the same AirMeta id', async () => {
    using database = migrated()
    const { db } = database
    const songs = createSongsRepo(db)
    await item(db, 'held-track', PROVIDERS.airmetaSong, 5)
    await item(db, 'unheld-standalone', PROVIDERS.airmetaStandaloneSong, null)

    expect(await songs.identify('unheld-standalone', identity(SONG), 2)).toEqual({
      itemId: 'held-track',
      mergedFrom: 'unheld-standalone',
    })
    expect(await live(db, 'unheld-standalone')).toEqual([])
    expect(await idsOf(db, 'held-track')).toEqual([`airmeta-song:${SONG}`, `airmeta-standalone-song:${SONG}`])
  })

  it('keeps a held standalone apart from the held album track of the same AirMeta id', async () => {
    using database = migrated()
    const { db } = database
    const songs = createSongsRepo(db)
    await item(db, 'held-track', PROVIDERS.airmetaSong, 5)
    await item(db, 'held-standalone', PROVIDERS.airmetaStandaloneSong, 5)

    expect(await songs.identify('held-standalone', identity(SONG), 2)).toEqual({
      itemId: 'held-standalone',
      mergedFrom: null,
    })
    expect(await live(db, 'held-standalone')).toHaveLength(1)
    expect(await live(db, 'held-track')).toHaveLength(1)
  })

  it('joins the unheld standalone item the repair pairs with a held album track', async () => {
    using database = migrated()
    const { db, sqlite } = database
    const songs = createSongsRepo(db)
    const library = createLibraryCatalog(db)
    const object = {
      storageId: 'drive',
      key: 'file-1',
      path: 'A/1.flac',
      name: 'x.flac',
      sizeBytes: 1,
    }
    const scanned = await library.file(
      {
        collection: 'music',
        items: [
          { key: albumKey(ALBUM), card: { title: 'Album', details: {} } },
          {
            key: albumTrackKey(ALBUM, 1, 1),
            indexNumber: 1,
            parentIndexNumber: 1,
            externalIds: [{ provider: PROVIDERS.airmetaSong, externalId: SONG }],
            card: { title: 'Song', details: {} },
          },
        ],
      },
      object,
    )
    sqlite.prepare('update jf_media_files set created_at = 1 where remote_id = ?').run(object.key)
    await item(db, 'unheld-standalone', PROVIDERS.airmetaStandaloneSong, null)

    expect(await songs.listHeldOnMovedFiles()).toHaveLength(1)
    expect(await songs.listUnheldOf([SONG])).toEqual(['unheld-standalone'])

    const published: unknown[] = []
    const recording = async (id: string) => ({ mediaKey: airMetaKey('song', id), idAliases: [] })
    const deps = {
      songsRepo: songs,
      events: { publish: async (event: unknown) => void published.push(event) },
      musicDetail: { recording } as never,
    }
    expect(await joinSongsLeftByMovedFiles(deps)).toEqual({ joined: 1 })

    expect(published).toEqual([
      { name: 'song.merged', payload: { fromItemId: 'unheld-standalone', toItemId: scanned.itemId } },
    ])
    expect(await songs.get('unheld-standalone')).toBeNull()
    expect(await idsOf(db, scanned.itemId)).toEqual(
      expect.arrayContaining([`airmeta-song:${SONG}`, `airmeta-standalone-song:${SONG}`]),
    )
  })
})

it('counts an album track with a file as held by every AirMeta id it answers to [spec: music/get/albums/album-song-held-by-any-id]', async () => {
  const ALIAS = 'mb-00000000-0000-4000-8000-000000000004'
  using database = migrated()
  const { db } = database
  const lifecycle = { createdAt: 1, updatedAt: 1 }
  await db.insert(storages).values({
    id: 'drive',
    name: 'Drive',
    kind: 's3',
    endpoint: 'https://s3.test',
    bucket: 'media',
    credentialsEncrypted: 'sealed',
    ...lifecycle,
  })
  const item = (id: string, type: 'MusicAlbum' | 'Audio', parentId: string | null) => ({
    id,
    type,
    parentId,
    title: id,
    sortTitle: id,
    details: {},
    addedAt: 1,
    ...lifecycle,
  })
  await db.insert(jfMediaItems).values(item('album', 'MusicAlbum', null))
  await db.insert(jfMediaItems).values([item('held', 'Audio', 'album'), item('missing', 'Audio', 'album')])
  const id = (itemId: string, provider: string, externalId: string) => ({
    id: `${itemId}-${externalId}`,
    itemId,
    provider,
    externalId,
    ...lifecycle,
  })
  await db
    .insert(jfMediaItemExternalIds)
    .values([
      id('album', PROVIDERS.airmetaAlbum, ALBUM),
      id('held', PROVIDERS.airmetaSong, SONG),
      id('held', PROVIDERS.airmetaSong, ALIAS),
      id('missing', PROVIDERS.airmetaSong, OTHER),
    ])
  await db.insert(jfMediaFiles).values({
    id: 'file',
    itemId: 'held',
    storageId: 'drive',
    remoteId: 'file',
    remotePath: 'Artist/Album/Song.mp3',
    fileName: 'Song.mp3',
    size: 1,
    container: 'mp3',
    ...lifecycle,
  })
  const library = createMusicLibraryRepo(db)
  const key = (song: string) => airMetaKey('song', song)
  const asked = [key(ALIAS), key(SONG), key(OTHER)]

  expect((await library.heldSongKeys(airMetaKey('album', ALBUM), asked)).sort()).toEqual([key(SONG), key(ALIAS)])
  expect(await library.heldSongKeys(airMetaKey('album', ALBUM), [key(ALIAS)])).toEqual([key(ALIAS)])
  expect(await library.heldSongKeys(airMetaKey('album', OTHER), asked)).toEqual([])
})
