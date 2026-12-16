import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { jfMediaItemExternalIds, jfMediaItems, songIdentities } from '@server/db/schema'
import { airMetaKey } from '@shared/media-key'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { expect, it } from 'vitest'
import { PROVIDERS } from '../domain/item-keys'
import { createPlaylistItemResolver } from './songs'

it('resolves a source song to its library item once the library holds it [spec: music/playlists/in-jellyfin]', async () => {
  using sqlite = new DatabaseSync(':memory:')
  const migrations = new URL('../../../../migrations/', import.meta.url)
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  const db = drizzle(async (sql, params, method) => {
    const statement = sqlite.prepare(sql)
    if (method === 'run') {
      statement.run(...(params as SQLInputValue[]))
      return { rows: [] }
    }
    statement.setReturnArrays(true)
    return { rows: statement.all(...(params as SQLInputValue[])) }
  })
  const lifecycle = { createdAt: 1, updatedAt: 1 }
  const second = 'mb-00000000-0000-4000-8000-000000000001'
  const waiting = 'mb-00000000-0000-4000-8000-000000000002'
  const album = 'mb-00000000-0000-4000-8000-000000000003'
  await db.insert(jfMediaItems).values(
    [
      { id: 'source-second', addedAt: null },
      { id: 'source-waiting', addedAt: null },
      { id: 'source-deleted-match', addedAt: null },
      { id: 'filed-album-track', addedAt: 1 },
      { id: 'filed-standalone', addedAt: 1 },
      { id: 'catalog-only', addedAt: null },
      { id: 'removed-track', addedAt: 1, deletedAt: 2 },
    ].map((item) => ({
      ...item,
      ...lifecycle,
      type: 'Audio' as const,
      title: item.id,
      sortTitle: item.id,
      details: {},
    })),
  )
  await db.insert(jfMediaItemExternalIds).values([
    { id: 'album', itemId: 'filed-album-track', provider: PROVIDERS.airmetaSong, externalId: second, ...lifecycle },
    {
      id: 'standalone',
      itemId: 'filed-standalone',
      provider: PROVIDERS.airmetaStandaloneSong,
      externalId: second,
      ...lifecycle,
    },
    {
      id: 'waiting',
      itemId: 'catalog-only',
      provider: PROVIDERS.airmetaStandaloneSong,
      externalId: waiting,
      ...lifecycle,
    },
    {
      id: 'removed',
      itemId: 'removed-track',
      provider: PROVIDERS.airmetaSong,
      externalId: waiting,
      ...lifecycle,
    },
  ])
  await db.insert(songIdentities).values(
    [
      { id: 'second', itemId: 'source-second', songKey: airMetaKey('song', second) },
      { id: 'waiting', itemId: 'source-waiting', songKey: airMetaKey('song', waiting) },
      { id: 'stale', itemId: 'source-deleted-match', songKey: airMetaKey('song', second), deletedAt: 2 },
    ].map((identity) => ({ ...identity, ...lifecycle, albumKey: airMetaKey('album', album) })),
  )

  const resolve = createPlaylistItemResolver(db)
  const ids = ['source-second', 'source-waiting', 'source-deleted-match', 'unmatched']
  expect(await resolve(ids)).toEqual(new Map([['source-second', 'filed-album-track']]))
  await db.update(jfMediaItems).set({ addedAt: 2 }).where(eq(jfMediaItems.id, 'catalog-only'))
  expect(await resolve(ids)).toEqual(
    new Map([
      ['source-second', 'filed-album-track'],
      ['source-waiting', 'catalog-only'],
    ]),
  )
})
