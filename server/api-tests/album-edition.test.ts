import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import {
  albumKey,
  artistKey,
  type CatalogNode,
  getLibraryAlbum,
  PROVIDERS,
  refreshLibraryMetadata,
} from '@server/modules/library'
import { artistProfile } from '@server/test-support/airmeta-artist'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileObject } from './library-fixtures'

const RELEASE_GROUP = 'e7acb0ae-b60b-4ed1-94d0-bc15ddd632e4'
const ARTIST = '79239441-bfd5-4981-a70c-55c3f15c1287'
const ALBUM_KEY = `musicbrainz:release-group:${RELEASE_GROUP}`
const STORAGE = 'edition-storage'
const DAY_MS = 86_400_000

const recording = {
  luvin: '8f26c20b-6954-4f7e-ab61-7b15d40c63a0',
  radio: 'cfaae049-a160-48c9-8e04-09fade6c9edf',
  sinner: 'e382f2f6-8c66-4cea-9b17-30651259a264',
  remix: 'a02b6f3f-1e69-4098-a030-5f4c1108f321',
  wild: '2dc7e79c-43e2-4195-9283-eb72ca6454d8',
  falling: '9ae54ab3-89e8-4aea-8d1b-14687625902f',
}

type Track = { position: number; title: string; recording: string | null }

const editionA: Track[] = [
  { position: 1, title: 'Give Me All Your Luvin’', recording: recording.luvin },
  { position: 2, title: 'Turn Up the Radio', recording: recording.radio },
  { position: 3, title: 'I’m a Sinner', recording: recording.sinner },
  { position: 4, title: 'Masterpiece (Kid Capri’s remix)', recording: recording.remix },
  { position: 5, title: 'B‐Day Song', recording: null },
]

const editionB: Track[] = [
  { position: 1, title: 'Girl Gone Wild', recording: recording.wild },
  { position: 2, title: 'Give Me All Your Luvin’', recording: recording.luvin },
  { position: 3, title: 'Turn Up the Radio', recording: recording.radio },
  { position: 4, title: 'I’m a Sinner', recording: recording.sinner },
  { position: 5, title: 'Falling Free', recording: recording.falling },
]

function trackNode(track: Track): CatalogNode {
  return {
    key: {
      type: 'Audio',
      provider: PROVIDERS.musicbrainzAlbumTrack,
      externalId: `${RELEASE_GROUP}/1/${track.position}`,
    },
    indexNumber: track.position,
    parentIndexNumber: 1,
    externalIds: track.recording ? [{ provider: PROVIDERS.musicbrainzRecording, externalId: track.recording }] : [],
    card: { title: track.title, runtimeTicks: 2_400_000_000, details: { creators: ['Madonna'] } },
  }
}

function albumNodes(): CatalogNode[] {
  return [
    { key: artistKey(ARTIST), card: { title: 'Madonna' } },
    { key: albumKey(RELEASE_GROUP), card: { title: 'MDNA', year: 2012, details: { creators: ['Madonna'] } } },
  ]
}

async function fileOnEditionA(track: Track) {
  await fileObject(
    {
      collection: 'music',
      items: [...albumNodes(), trackNode(track)],
      siblings: editionA.filter((other) => other !== track).map(trackNode),
      mediaInfo: {},
    },
    { storageId: STORAGE, objectKey: `Madonna/MDNA/${track.position} ${track.title}.flac` },
  )
}

async function fileOnEditionB(track: Track) {
  await fileObject(
    { collection: 'music', items: [...albumNodes(), trackNode(track)], mediaInfo: {} },
    { storageId: STORAGE, objectKey: `Madonna/MDNA (2012)/${track.position} ${track.title}.flac` },
  )
}

function airmetaServes(tracks: Track[]) {
  const reads: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === `/api/music/artists/${ARTIST}`) return Response.json(artistProfile(ARTIST, 'Madonna'))
    if (url.pathname !== `/api/music/albums/${RELEASE_GROUP}`) return new Response('down', { status: 503 })
    reads.push(url.pathname)
    const edition = { mbid: '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29', title: 'MDNA', date: '2012-03-23' }
    return Response.json({
      requestedId: RELEASE_GROUP,
      releaseGroup: RELEASE_GROUP,
      title: 'MDNA',
      aliases: [],
      disambiguation: null,
      artist: 'Madonna',
      artists: [{ mbid: ARTIST, name: 'Madonna', joinPhrase: '' }],
      firstReleaseDate: '2012-03-23',
      primaryType: 'Album',
      secondaryTypes: [],
      genres: ['pop'],
      preferredRelease: { ...edition, country: 'XW', status: 'Official', barcode: null, formats: ['CD'] },
      editions: [{ ...edition, country: 'XW', status: 'Official' }],
      degraded: false,
      imageUrl: null,
      thumbnailUrl: null,
      fallbackImageUrl: null,
      backImageUrl: null,
      discs: [{ discNumber: 1, title: null, format: 'CD' }],
      tracks: tracks.map((track) => ({
        position: track.position,
        discNumber: 1,
        title: track.title,
        recording: track.recording,
        length: 240_000,
      })),
    })
  })
  return reads
}

afterEach(() => vi.unstubAllGlobals())

describe('an album whose track list changes edition', () => {
  it('moves the files it held onto the new track list and leaves below it only songs the edition lacks [spec: music/library/album-edition-changed]', async () => {
    const now = Date.now()
    await env.DB.prepare(
      `INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, created_at, updated_at)
       VALUES (?, 'Drive', 's3', 'https://s3.test', 'media', 'encrypted', ?, ?)`,
    )
      .bind(STORAGE, now, now)
      .run()
    for (const track of editionA.filter((track) => track.position !== 4)) await fileOnEditionA(track)
    for (const track of editionB.filter((track) => track.position === 1 || track.position === 5))
      await fileOnEditionB(track)

    const reads = airmetaServes(editionB)
    const deps = createDeps(env)
    const links = { trackStream: (id: string) => `/stream/${id}` }
    const refreshed = await refreshLibraryMetadata(deps, '', new Date(now + 8 * DAY_MS))

    const held = await getLibraryAlbum(deps, ALBUM_KEY, links)
    const placed = Object.fromEntries((held?.tracks ?? []).map((track) => [track.title, track.trackNumber]))
    expect(placed).toEqual({
      'Girl Gone Wild': 1,
      'Give Me All Your Luvin’': 2,
      'Turn Up the Radio': 3,
      'I’m a Sinner': 4,
      'Falling Free': 5,
      'B‐Day Song': null,
    })
    expect(held?.album.listedTrackCount).toBe(5)
    expect(refreshed).toEqual({ refreshed: 2, failed: 0 })
    expect(reads).toEqual([`/api/music/albums/${RELEASE_GROUP}`])

    expect(await refreshLibraryMetadata(deps, '', new Date(now + 16 * DAY_MS))).toEqual({ refreshed: 2, failed: 0 })
    const again = await getLibraryAlbum(deps, ALBUM_KEY, links)
    expect(again?.tracks.map((track) => [track.title, track.trackNumber])).toEqual(
      held?.tracks.map((track) => [track.title, track.trackNumber]),
    )
  })
})
