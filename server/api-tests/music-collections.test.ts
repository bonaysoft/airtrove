import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import type { SongInput } from '@server/modules/library'
import { albumKey, artistKey, PROVIDERS } from '@server/modules/library'
import { albumTrackKey } from '@server/modules/library/domain/item-keys'
import type { SubscriptionRecord } from '@server/modules/subscriptions/ports'
import { subscriptionRecord } from '@server/modules/subscriptions/testing'
import { readPlaylistPage } from '@server/modules/views/usecases/composed-pages'
import type { PlaylistPage, PlaylistPageTrack } from '@shared/types/views'
import { beforeEach, describe, expect, it } from 'vitest'
import { fileObject } from './library-fixtures'
import { sessionCookie, sessionInsert } from './sessions'

const USER_ID = 'music-test-user'
const CONNECTOR_ID = 'music-test-connector'
const SOURCE_ID = 'music-test-source'
const OTHER_USER_ID = 'music-test-other-user'
const OTHER_CONNECTOR_ID = 'music-test-other-connector'

beforeEach(async () => {
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
      USER_ID,
      'Music Tester',
      'music-repo@app.test',
      'admin',
      Date.now(),
      Date.now(),
    ),
    env.DB.prepare(
      'INSERT INTO connectors (id, user_id, kind, external_account_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(CONNECTOR_ID, USER_ID, 'netease', 'netease-user', 'Netease User', now, now),
    env.DB.prepare(
      'INSERT INTO music_sources (id, platform, external_account_id, credentials_encrypted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(SOURCE_ID, 'netease', 'instance-account', 'v1.sealed', Date.now(), Date.now()),
  ])
})

async function chosenPlaylist(deps: ReturnType<typeof createDeps>, userId: string, connectorId: string, id: string) {
  const list = await deps.playlistsRepo.create({ ownerUserId: userId, name: id, itemIds: [] })
  const playlist = await deps.subscriptionsRepo.create(
    subscriptionRecord({
      userId,
      source: 'playlist',
      sourceKey: `netease:${id}`,
      connectorId,
      listId: list.id,
      action: 'mark',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
  )
  return { playlist: playlist as SubscriptionRecord, listId: list.id }
}

describe('songs, lists and synced playlists in D1', () => {
  it('keeps every playlist the service lists on the connector, more than 100 included', async () => {
    const deps = createDeps(env)
    const offered = Array.from({ length: 105 }, (_, index) => playlistInput(`playlist-${index}`))
    await deps.connectorsRepo.setPlaylists(CONNECTOR_ID, offered)
    expect((await deps.connectorsRepo.get(USER_ID, CONNECTOR_ID))?.playlists).toHaveLength(105)

    await deps.connectorsRepo.setPlaylists(CONNECTOR_ID, offered.slice(0, 104))
    const remaining = (await deps.connectorsRepo.get(USER_ID, CONNECTOR_ID))?.playlists ?? []
    expect(remaining.map((item) => item.externalId)).not.toContain('playlist-104')
    expect(remaining).toEqual(offered.slice(0, 104))
  }, 15_000)

  it('keeps the original track on a manual request, and requests the rest of the playlist from its page [spec: music/playlists/request-with-original]', async () => {
    const deps = createDeps(env)
    const token = crypto.randomUUID()
    await sessionInsert(env.DB, USER_ID, token).run()
    const cookie = await sessionCookie(token)
    const group = crypto.randomUUID()
    const [recording, other] = [crypto.randomUUID(), crypto.randomUUID()]
    const recordingKey = `musicbrainz:recording:${recording}`
    const otherKey = `musicbrainz:recording:${other}`
    const [trackId, otherId, unmatchedId] = await deps.songsRepo.record([
      songInput('287319'),
      songInput('287320'),
      songInput('287321'),
    ])
    if (!trackId || !otherId || !unmatchedId) throw new Error('The playlist tracks were not created.')
    const { listId } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'request-original')
    await deps.playlistsRepo.replace(listId, [trackId, otherId, unmatchedId])
    for (const [id, key] of [
      [trackId, recordingKey],
      [otherId, otherKey],
    ] as const) {
      await deps.songsRepo.setMatch(
        id,
        { recordingKey: key, albumKey: `musicbrainz:release-group:${group}`, checkedAt: 1_000 },
        1_000,
      )
    }
    for (const [position, title, mbid] of [
      [2, 'Paranoid Android', recording],
      [3, 'Subterranean Homesick Alien', other],
    ] as const) {
      await deps.libraryCatalog.describe({
        collection: 'music',
        items: [
          { key: albumKey(group), card: { title: 'OK Computer' } },
          {
            key: albumTrackKey(group, 1, position),
            indexNumber: position,
            parentIndexNumber: 1,
            card: { title },
            externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: mbid }],
          },
        ],
      })
    }

    const response = await app.request(
      'https://app.test/api/requests',
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ mediaKey: 'netease:track:287319' }),
      },
      env,
    )
    expect(response.status).toBe(201)
    const request = (await response.json()) as { id: string; mediaKey: string }
    expect(request.mediaKey).toBe(recordingKey)
    expect(await deps.requestsRepo.get(request.id)).toMatchObject({ sourceTrackId: trackId })

    const requestPlaylist = () =>
      app.request(`https://app.test/api/playlists/${listId}/requests`, { method: 'POST', headers: { cookie } }, env)
    const first = await requestPlaylist()
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ requested: 1, remaining: 0 })
    expect(await deps.requestsRepo.listForRequester(USER_ID, [recordingKey])).toHaveLength(1)
    const [made] = await deps.requestsRepo.listForRequester(USER_ID, [otherKey])
    expect(made).toMatchObject({ sourceTrackId: otherId })
    expect(await (await requestPlaylist()).json()).toEqual({ requested: 0, remaining: 0 })

    const page = await app.request(`https://app.test/api/playlists/${listId}`, { headers: { cookie } }, env)
    expect(page.status).toBe(200)
    const body = (await page.json()) as PlaylistPage
    expect(body.source).toMatchObject({ provider: 'netease' })
    expect(
      body.entries.map((entry) => {
        const track = entry as PlaylistPageTrack
        return [track.title, track.musicbrainz, track.request !== null]
      }),
    ).toEqual([
      ['287319', 'matched', true],
      ['287320', 'matched', true],
      ['287321', 'pending', false],
    ])
  })

  it('keeps the songs a playlist subscription has handled, once each, until it ends', async () => {
    const deps = createDeps(env)
    const { playlist } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'handled')
    const ids = await deps.songsRepo.record([songInput('h-1'), songInput('h-2')])
    await deps.subscriptionsRepo.recordItems(
      playlist.id,
      ids.map((itemId) => ({ itemId, state: 'seen' as const })),
      1_000,
    )
    await deps.subscriptionsRepo.recordItems(playlist.id, [{ itemId: ids[0] as string, state: 'requested' }], 2_000)
    const handled = await deps.subscriptionsRepo.items(playlist.id)
    expect(handled.get(ids[0] as string)).toMatchObject({ state: 'requested', firstSeenAt: 1_000 })
    await deps.subscriptionsRepo.forgetItemsExcept(playlist.id, [ids[0] as string])
    expect([...(await deps.subscriptionsRepo.items(playlist.id)).keys()]).toEqual([ids[0]])
  })

  it('replaces a playlist of more than 25 songs, and knows which songs a member keeps on one', async () => {
    const deps = createDeps(env)
    const { listId } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'large-playlist')
    const itemIds = await deps.songsRepo.record(Array.from({ length: 30 }, (_, index) => songInput(`large-${index}`)))

    await deps.playlistsRepo.replace(listId, itemIds)
    const songs = await deps.playlistsRepo.songs(listId)
    expect(songs.map((entry) => entry.song.externalId)).toEqual(
      Array.from({ length: 30 }, (_, index) => `large-${index}`),
    )

    const [extra] = await deps.songsRepo.record([songInput('large-extra')])
    await deps.playlistsRepo.replace(listId, [...itemIds.slice(1), extra as string])
    expect(await deps.playlistsRepo.songs(listId)).toHaveLength(30)
    expect(await deps.playlistsRepo.holdsSong(USER_ID, itemIds[0] as string)).toBe(false)
    expect(await deps.playlistsRepo.holdsSong(USER_ID, extra as string)).toBe(true)
    expect(await deps.playlistsRepo.holdsSong('someone-else', extra as string)).toBe(false)
  })

  it('keeps one answer per music source and song, which every member sees', async () => {
    const now = Date.now()
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO users (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(OTHER_USER_ID, 'Other Member', 'music-repo-other@app.test', 'user', Date.now(), Date.now()),
      env.DB.prepare(
        'INSERT INTO connectors (id, user_id, kind, external_account_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(OTHER_CONNECTOR_ID, OTHER_USER_ID, 'netease', 'other-netease-user', 'Other', now, now),
    ])
    const deps = createDeps(env)
    const mine = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'shared-mine')
    const theirs = await chosenPlaylist(deps, OTHER_USER_ID, OTHER_CONNECTOR_ID, 'shared-theirs')
    const [seven, eight] = await deps.songsRepo.record([songInput('track-7'), songInput('track-8')])
    await deps.playlistsRepo.replace(mine.listId, [seven as string])
    await deps.playlistsRepo.replace(theirs.listId, [seven as string, eight as string])

    const listed = await deps.listedSongsRepo.listListed('netease', null, 500)
    const due = listed.filter((song) => ['track-7', 'track-8'].includes(song.externalId))
    expect(due.map((song) => song.externalId).sort()).toEqual(['track-7', 'track-8'])
    await deps.songAvailabilityRepo.save(
      SOURCE_ID,
      due.map((song) => ({
        itemId: song.id,
        status: song.externalId === 'track-7' ? ('available' as const) : ('unavailable' as const),
        reason: song.externalId === 'track-7' ? null : ('membership_required' as const),
        providerCode: '200',
        providerDetails: song.externalId === 'track-7' ? {} : ({ fee: 1 } as Record<string, number>),
        checkedAt: 1_000,
      })),
    )

    const availability = async (userId: string, listId: string) =>
      (await readPlaylistPage(deps, userId, listId)).entries.map((entry) => (entry as PlaylistPageTrack).availability)
    expect(await availability(USER_ID, mine.listId)).toEqual([{ status: 'available', reason: null }])
    expect(await availability(OTHER_USER_ID, theirs.listId)).toEqual([
      { status: 'available', reason: null },
      { status: 'unavailable', reason: 'membership_required' },
    ])
    await expect(readPlaylistPage(deps, USER_ID, theirs.listId)).rejects.toThrow('Playlist not found.')

    await env.DB.prepare('UPDATE music_sources SET deleted_at = ? WHERE id = ?').bind(Date.now(), SOURCE_ID).run()
    expect(await availability(USER_ID, mine.listId)).toEqual([{ status: 'unknown', reason: null }])
    await deps.songAvailabilityRepo.clear(SOURCE_ID)
    expect(await deps.songAvailabilityRepo.forItems(SOURCE_ID, [seven as string])).toEqual(new Map())
  })

  it('lists songs the library lacks beside those it holds, and says which are held', async () => {
    const deps = createDeps(env)
    const storage = await env.DB.prepare(
      `INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, is_default, is_enabled, created_at, updated_at)
       VALUES (?, 'Music', 's3', 'https://s3.music.test', 'media', 'v1.sealed', 0, 1, ?, ?) RETURNING id`,
    )
      .bind(crypto.randomUUID(), Date.now(), Date.now())
      .first<{ id: string }>()
    const releaseGroup = crypto.randomUUID()
    const recording = crypto.randomUUID()
    await fileObject(
      {
        collection: 'music',
        items: [
          { key: artistKey(crypto.randomUUID()), card: { title: 'Radiohead' } },
          { key: albumKey(releaseGroup), card: { title: 'OK Computer' } },
          {
            key: albumTrackKey(releaseGroup, 1, 2),
            indexNumber: 2,
            parentIndexNumber: 1,
            card: { title: 'Paranoid Android' },
            externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: recording }],
          },
        ],
      },
      { storageId: storage?.id as string, objectKey: 'Music/Radiohead/OK Computer/02 Paranoid Android.flac' },
    )
    const { listId } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'held-mix')
    const [held, missing] = await deps.songsRepo.record([songInput('paranoid'), songInput('not-held')])
    await deps.songsRepo.setMatch(
      held as string,
      {
        recordingKey: `musicbrainz:recording:${recording}`,
        albumKey: `musicbrainz:release-group:${releaseGroup}`,
        checkedAt: 1_000,
      },
      1_000,
    )
    await deps.playlistsRepo.replace(listId, [held as string, missing as string])

    const list = await readPlaylistPage(deps, USER_ID, listId)
    expect(
      list.entries.map((entry) => {
        const track = entry as PlaylistPageTrack
        return [track.title, track.held, track.musicbrainz]
      }),
    ).toEqual([
      ['paranoid', true, 'matched'],
      ['not-held', false, 'pending'],
    ])
  })
})

function playlistInput(externalId: string) {
  return {
    id: crypto.randomUUID(),
    externalId,
    title: externalId,
    description: null,
    coverUrl: null,
    ownerName: 'Music Tester',
    trackCount: 0,
    remoteUpdatedAt: null,
  }
}

function songInput(externalId: string): SongInput {
  return {
    provider: 'netease',
    externalId,
    title: externalId,
    artists: ['Artist'],
    coverUrl: null,
    durationMs: 180_000,
    album: null,
  }
}

it('keeps different recordings at the same album position apart across rescans', async () => {
  const group = crypto.randomUUID()
  const file = (number: number, title: string, id: string) =>
    fileObject(
      {
        collection: 'music',
        items: [
          { key: albumKey(group), card: { title: 'Album' } },
          {
            key: albumTrackKey(group, 1, number),
            indexNumber: number,
            parentIndexNumber: 1,
            card: { title },
            externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: id }],
          },
        ],
      },
      { storageId: 'drive', objectKey: `${title}.flac` },
    )
  const first = await file(1, 'Remix', 'a')
  const other = await file(1, 'Original', 'b')
  expect(other.itemId).not.toBe(first.itemId)
  expect((await file(1, 'Original', 'b')).itemId).toBe(other.itemId)
  expect((await file(4, 'Remix', 'a')).itemId).toBe(first.itemId)
})
