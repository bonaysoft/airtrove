import { spawnSync } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HeldPort } from './support/held-port'
import { ensurePro } from './support/pro'
import { addS3Storage, expect, joinNode, type Rig, test } from './support/stream-fixtures'

const ALBUM_ID = '01a27b53-b461-7caa-a89c-92572d2c3d31'
const ARTIST_ID = '01a27b53-b461-7caa-a89c-92572d2c3d32'
const SONG_ID = '01a27b53-b461-7caa-a89c-92572d2c3d34'
const FILED = '/s3/media/library/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac'
const SECONDS = 20
const EDITION = {
  mbid: '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d39',
  title: 'OK Computer',
  date: '1997-05-21',
  country: null,
  status: 'Official',
}

function taggedSong(): Buffer {
  // biome-ignore format: one ffmpeg option per line
  const made = spawnSync('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${SECONDS}`,
    '-c:a', 'flac',
    '-metadata', 'album=OK Computer',
    '-metadata', 'artist=Radiohead',
    '-metadata', 'title=Paranoid Android',
    '-metadata', 'track=2',
    '-f', 'flac', 'pipe:1',
  ])
  if (made.status !== 0) throw new Error(`ffmpeg failed: ${made.error ?? made.stderr}`)
  return made.stdout
}

function airindexAndStorage(rig: Rig, outside: HeldPort, song: Buffer) {
  const origin = `http://outside.localtest.me:${outside.port}`
  const addon = `http://localhost:${outside.port}/anynab`
  const state = { origin, addon, searched: [] as URLSearchParams[], fetched: 0, objects: new Map<string, Buffer>() }
  const parts = new Map<number, Buffer>()
  rig.defer(outside.lend((req, res) => void handle(req, res).catch(() => res.destroy())))
  return state

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://outside')
    const path = decodeURIComponent(url.pathname)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    const json = (payload: unknown) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
    if (path === '/anynab/manifest') return json(MANIFEST)
    if (path === '/anynab/releases') {
      state.searched.push(url.searchParams)
      return json({ items: releases(origin) })
    }
    if (path === '/dl/flac-token') {
      state.fetched += 1
      return res
        .writeHead(200, {
          'Content-Type': 'audio/flac',
          'Content-Length': song.length,
          'Content-Disposition': "attachment; filename*=UTF-8''Radiohead%20-%20Paranoid%20Android.flac",
        })
        .end(song)
    }
    if (path === '/api/mirrors/providers') {
      return json({ items: [{ id: 'musicbrainz', name: 'MusicBrainz', basePath: '/api/mirrors/musicbrainz' }] })
    }
    if (path === `/api/music/albums/${ALBUM_ID}`) return json(album())
    if (path === `/api/music/recordings/${SONG_ID}`) return json(recording())
    if (!path.startsWith('/s3/')) return res.writeHead(404).end()
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      parts.clear()
      return res
        .writeHead(200, { 'Content-Type': 'application/xml' })
        .end('<InitiateMultipartUploadResult><UploadId>one</UploadId></InitiateMultipartUploadResult>')
    }
    if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
      parts.set(Number(url.searchParams.get('partNumber')), body)
      return res.writeHead(200, { ETag: '"part"' }).end()
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      state.objects.set(path, Buffer.concat([...parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part)))
      return res
        .writeHead(200, { 'Content-Type': 'application/xml' })
        .end('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
    }
    const object = state.objects.get(path)
    if (!object) return res.writeHead(404).end()
    return res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': object.length }).end(object)
  }
}

const MANIFEST = {
  id: 'com.example.airindex',
  name: 'AirIndex',
  apiVersions: ['2026-12-20'],
  auth: 'none',
  protocols: ['http'],
  searches: { album: ['q', 'artist', 'album'], song: ['q', 'artist', 'track'] },
}

function releases(origin: string) {
  const release = (format: string, token: string) => ({
    id: `airindex-${token}`,
    protocol: 'http',
    kind: 'song',
    title: `Radiohead - Paranoid Android [${format}]`,
    size: 1000000,
    source: { name: 'AirIndex' },
    file: { url: `${origin}/dl/${token}` },
  })
  return [release('MP3 320', 'mp3-token'), release('FLAC', 'flac-token')]
}

function album() {
  const track = (position: number, title: string, airmetaId: string) => ({
    position,
    discNumber: 1,
    title,
    length: SECONDS * 1000,
    recording: null,
    airmetaId,
  })
  return {
    airmetaId: ALBUM_ID,
    identity: { id: ALBUM_ID, aliases: [] },
    requestedId: ALBUM_ID,
    releaseGroup: null,
    title: 'OK Computer',
    aliases: [],
    disambiguation: null,
    artist: 'Radiohead',
    artists: [{ airmetaId: ARTIST_ID, name: 'Radiohead', joinPhrase: '' }],
    firstReleaseDate: '1997-05-21',
    primaryType: 'Album',
    secondaryTypes: [],
    genres: [],
    preferredRelease: { ...EDITION, barcode: null, label: null, catalogNumber: null, formats: ['CD'] },
    editions: [EDITION],
    discs: [{ discNumber: 1, title: null, format: 'CD' }],
    tracks: [track(1, 'Airbag', '01a27b53-b461-7caa-a89c-92572d2c3d33'), track(2, 'Paranoid Android', SONG_ID)],
    imageUrl: null,
    thumbnailUrl: null,
    backImageUrl: null,
    fallbackImageUrl: null,
    degraded: false,
  }
}

function recording() {
  return {
    airmetaId: SONG_ID,
    identity: { id: SONG_ID, aliases: [] },
    requestedId: SONG_ID,
    recording: null,
    title: 'Paranoid Android',
    artists: [{ airmetaId: ARTIST_ID, name: 'Radiohead', joinPhrase: '' }],
    length: SECONDS * 1000,
    isrcs: [],
    disambiguation: null,
    editions: [],
    album: { airmetaId: ALBUM_ID, title: 'OK Computer', year: 1997, primaryType: 'Album' },
    degraded: false,
    imageUrl: null,
    thumbnailUrl: null,
    fallbackImageUrl: null,
  }
}

test('a member gets one song, the node downloads the file a music indexer serves and files it on its album [spec: music/get/songs/song-filed-from-an-indexer]', async ({
  page,
  stack,
  rig,
}) => {
  test.setTimeout(120_000)
  const song = taggedSong()
  const outside = airindexAndStorage(rig, stack.outside, song)
  await ensurePro(page, stack.cloud)
  const api = page.request
  const indexer = await api.post('/api/indexers', {
    data: {
      description: 'AirIndex',
      kind: 'anynab',
      endpoint: outside.addon,
      enabled: true,
      credentials: {},
      options: { trusted: 'true' },
    },
  })
  expect(indexer.status(), await indexer.text()).toBe(201)
  const { id: indexerId } = (await indexer.json()) as { id: string }
  rig.defer(() => api.delete(`/api/indexers/${indexerId}`))
  await addS3Storage(api, outside.origin, 'Song S3')
  await joinNode(api, rig, 'Song node')

  await page.goto(`/music/albums/${ALBUM_ID}`)
  await page.getByRole('button', { name: 'Get Paranoid Android' }).click()
  await expect
    .poll(
      async () => {
        const list = await (await api.get('/api/requests?include=download&page=1&pageSize=20')).json()
        const request = list.items.find((item: { mediaKey: string }) => item.mediaKey === `airmeta:song:${SONG_ID}`)
        if (request?.status === 'pending') await api.put(`/api/requests/${request.id}/approval`)
        return request?.download?.status
      },
      { timeout: 90_000, intervals: [1000] },
    )
    .toBe('completed')
  expect(outside.searched.map((params) => params.get('q'))).toContain('Radiohead Paranoid Android')
  expect(outside.fetched).toBe(1)
  expect(outside.objects.get(FILED)?.equals(song)).toBe(true)

  await page.reload()
  const tracks = page.getByRole('region', { name: 'Track list' })
  await expect(tracks.getByText('FLAC')).toHaveCount(1, { timeout: 30_000 })
  await expect(tracks.getByRole('button', { name: 'Get Paranoid Android' })).toHaveCount(0)
})
