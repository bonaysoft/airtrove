import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import type { SongInput } from '@server/modules/library'
import { albumKey, artistKey, PROVIDERS } from '@server/modules/library'
import { albumTrackKey } from '@server/modules/library/domain/item-keys'
import type { SubscriptionRecord } from '@server/modules/subscriptions/ports'
import { subscriptionRecord } from '@server/modules/subscriptions/testing'
import { getMusicCollection as readSongList } from '@server/modules/views/usecases/composed-pages'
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
  const list = await deps.songListsRepo.create(userId, id)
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

  it("keeps a playlist's automatic requests as its subscription's action", async () => {
    const deps = createDeps(env)
    const { playlist, listId } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'auto-requests')
    expect(playlist).toMatchObject({ action: 'mark', checkedAt: null })
    expect(
      await deps.subscriptionsRepo.create(
        subscriptionRecord({ userId: USER_ID, source: 'playlist', sourceKey: 'netease:auto-requests' }),
      ),
    ).toBeNull()

    expect(await deps.subscriptionsRepo.update(playlist.id, { action: 'request' }, 1_000)).toMatchObject({
      action: 'request',
      listId,
    })
    await deps.subscriptionsRepo.recordCheck(playlist.id, { added: 0, checkedAt: 2_000, nextCheckAt: null })
    expect(await deps.subscriptionsRepo.findByList(listId)).toMatchObject({ checkedAt: 2_000, action: 'request' })
    const requesting = async () =>
      (await deps.subscriptionsRepo.listLive('playlist', 500))
        .filter((item) => item.action === 'request')
        .map((item) => item.id)
    expect(await requesting()).toContain(playlist.id)

    await deps.subscriptionsRepo.update(playlist.id, { action: 'mark' }, 4_000)
    expect(await requesting()).not.toContain(playlist.id)
  })

  it('keeps the original track on a manual request and skips it when automatic requests are enabled [spec: music/playlists/request-with-original]', async () => {
    const deps = createDeps(env)
    const token = crypto.randomUUID()
    await sessionInsert(env.DB, USER_ID, token).run()
    const cookie = await sessionCookie(token)
    const recording = crypto.randomUUID()
    const group = crypto.randomUUID()
    const recordingKey = `musicbrainz:recording:${recording}`
    const [trackId] = await deps.songsRepo.record([songInput('287319')])
    if (!trackId) throw new Error('The playlist track was not created.')
    const { listId } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'request-original')
    await deps.songListsRepo.replace(listId, [trackId])
    await deps.songsRepo.setMatch(
      trackId,
      { recordingKey, albumKey: `musicbrainz:release-group:${group}`, checkedAt: 1_000 },
      1_000,
    )
    await deps.libraryCatalog.describe({
      collection: 'music',
      items: [
        { key: albumKey(group), card: { title: 'OK Computer' } },
        {
          key: albumTrackKey(group, 1, 2),
          indexNumber: 2,
          parentIndexNumber: 1,
          card: { title: 'Paranoid Android' },
          externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: recording }],
        },
      ],
    })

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

    const automatic = await app.request(
      `https://app.test/api/library/music/collections/${listId}/automatic-requests`,
      { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: '{}' },
      env,
    )
    expect(automatic.status).toBe(202)
    expect(await automatic.json()).toMatchObject({ requested: 0, automaticRequests: { enabled: true } })
    expect(await deps.requestsRepo.listForRequester(USER_ID, [recordingKey])).toHaveLength(1)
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

  it('replaces a playlist of more than 25 songs, and adds or removes one song as one entry', async () => {
    const deps = createDeps(env)
    const { listId } = await chosenPlaylist(deps, USER_ID, CONNECTOR_ID, 'large-playlist')
    const itemIds = await deps.songsRepo.record(Array.from({ length: 30 }, (_, index) => songInput(`large-${index}`)))

    await deps.songListsRepo.replace(listId, itemIds)
    const entries = await deps.songListsRepo.entries(listId)
    expect(entries.map((entry) => entry.song.externalId)).toEqual(
      Array.from({ length: 30 }, (_, index) => `large-${index}`),
    )

    const [extra] = await deps.songsRepo.record([songInput('large-extra')])
    await deps.songListsRepo.add(listId, extra as string)
    await deps.songListsRepo.add(listId, extra as string)
    expect(await deps.songListsRepo.entries(listId)).toHaveLength(31)
    expect(await deps.songListsRepo.remove(listId, itemIds[0] as string)).toBe(true)
    expect(await deps.songListsRepo.has(listId, [itemIds[0] as string, extra as string])).toEqual(new Set([extra]))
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
    await deps.songListsRepo.replace(mine.listId, [seven as string])
    await deps.songListsRepo.replace(theirs.listId, [seven as string, eight as string])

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

    expect((await readSongList(deps, USER_ID, mine.listId))?.tracks.map((track) => track.downloadStatus)).toEqual([
      'available',
    ])
    expect((await readSongList(deps, OTHER_USER_ID, theirs.listId))?.tracks).toEqual([
      expect.objectContaining({ downloadStatus: 'available' }),
      expect.objectContaining({ downloadStatus: 'unavailable', downloadReason: 'membership_required' }),
    ])
    expect(await readSongList(deps, USER_ID, theirs.listId)).toBeNull()

    await env.DB.prepare('UPDATE music_sources SET deleted_at = ? WHERE id = ?').bind(Date.now(), SOURCE_ID).run()
    expect((await readSongList(deps, USER_ID, mine.listId))?.tracks[0]).toMatchObject({ downloadStatus: 'unknown' })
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
    await deps.songListsRepo.replace(listId, [held as string, missing as string])

    const list = await readSongList(deps, USER_ID, listId)
    expect(list?.tracks.map((track) => [track.externalId, track.held, track.musicbrainz.status])).toEqual([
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
