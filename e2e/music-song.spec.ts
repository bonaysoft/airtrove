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
  const state = { origin, searched: [] as URLSearchParams[], fetched: 0, objects: new Map<string, Buffer>() }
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
    if (path === '/airindex/api') {
      if (url.searchParams.get('t') === 'caps')
        return res
          .writeHead(200)
          .end('<caps><searching><music-search available="yes" supportedParams="q,artist,track" /></searching></caps>')
      state.searched.push(url.searchParams)
      return res.writeHead(200, { 'Content-Type': 'application/rss+xml' }).end(feed(origin))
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

function feed(origin: string) {
  const item = (format: string, token: string, type: string) => `
    <item>
      <title>Radiohead - Paranoid Android [${format}]</title>
      <guid>airindex-${token}</guid>
      <enclosure url="${origin}/dl/${token}" length="1000000" type="${type}" />
      <torznab:attr name="protocol" value="http" />
      <torznab:attr name="category" value="3000" />
      <torznab:attr name="artist" value="Radiohead" />
      <torznab:attr name="album" value="OK Computer" />
    </item>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>${item('MP3 320', 'mp3-token', 'audio/mpeg')}${item('FLAC', 'flac-token', 'audio/flac')}
</channel></rss>`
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
      kind: 'torznab',
      endpoint: `${outside.origin}/airindex`,
      enabled: true,
      credentials: { apiKey: 'index-key' },
      options: {},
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
