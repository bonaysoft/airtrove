import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HeldPort } from './support/held-port'
import { expect, test } from './support/test'

const ALBUM_ID = '01a27b53-b461-7caa-a89c-92572d2c3d21'
const ARTIST_ID = '01a27b53-b461-7caa-a89c-92572d2c3d22'
const RELEASE_GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const RELEASE = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29'
const ARTIST = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'

const STORED = [
  { key: 'Airtrove/Movies/Inception (2010)/Inception (2010).mkv', size: 4_000 },
  { key: 'Airtrove/Movies/Inception (2010)/movie.nfo', size: 10 },
  { key: 'Airtrove/Series/Game of Thrones/Season 1/S01E01.mkv', size: 5_000 },
  { key: 'Airtrove/Music/Radiohead/OK Computer/01 Airbag.flac', size: 3_000 },
  { key: 'Airtrove/Books/Dune - Frank Herbert.epub', size: 2_000 },
  { key: 'Airtrove/Movies/Mystery Home Video.mkv', size: 7_000 },
  { key: 'Airtrove/Movies/Catalog Offline.mkv', size: 1_000 },
  { key: 'Outside/Other (2001).mkv', size: 4_000 },
]

const BOOK_WORK = {
  airmetaId: '01a27b53-b461-7caa-a89c-92572d2c3d25',
  work: 'OL893415W',
  title: 'Dune',
  localizedTitle: null,
  authors: [{ airmetaId: null, id: null, name: 'Frank Herbert' }],
  languages: ['eng'],
  firstPublishYear: 1965,
  coverUrl: null,
  isbns13: ['9780441013593'],
}

const albumSearch = (url: URL) => {
  const items =
    url.searchParams.get('q') === 'OK Computer'
      ? [
          {
            airmetaId: ALBUM_ID,
            releaseGroup: RELEASE_GROUP,
            title: 'OK Computer',
            names: [{ value: 'OK Computer', primary: true }],
            aliases: [],
            disambiguation: null,
            artist: 'Radiohead',
            artists: [{ airmetaId: ARTIST_ID, mbid: ARTIST, name: 'Radiohead' }],
            firstReleaseDate: '1997-05-21',
            primaryType: 'Album',
            secondaryTypes: [],
            imageUrl: null,
            thumbnailUrl: null,
            fallbackImageUrl: null,
          },
        ]
      : []
  return { items, pagination: { page: 1, total: items.length, totalPages: 1 }, degraded: false }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
    })
    req.on('end', () => resolve(body))
  })
}

function serveScanUpstreams(outside: HeldPort, outsideOrigin: string) {
  const batches: string[][] = []
  const release = outside.lend(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', outsideOrigin)
    const path = decodeURIComponent(url.pathname)
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (path === '/s3/media' && req.method === 'HEAD') {
      res.writeHead(200)
      res.end()
      return
    }
    if (path === '/s3/media' && req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const contents = STORED.filter((item) => item.key.startsWith(prefix))
        .map(
          (item) =>
            `<Contents><Key>${item.key}</Key><Size>${item.size}</Size><ETag>&quot;stable-version&quot;</ETag></Contents>`,
        )
        .join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`)
      return
    }
    if (path === '/api/mirrors/providers') {
      return json(200, {
        items: [
          { id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' },
          { id: 'musicbrainz', name: 'MusicBrainz', basePath: '/api/mirrors/musicbrainz' },
          { id: 'openlibrary', name: 'Open Library', basePath: '/api/mirrors/openlibrary' },
        ],
      })
    }
    if (path === '/api/mirrors/tmdb/search/multi') {
      const query = url.searchParams.get('query') ?? ''
      if (query === 'Catalog Offline') return json(502, { message: 'Catalog temporarily unavailable' })
      if (/inception/iu.test(query)) {
        return json(200, {
          results: [{ id: 27205, media_type: 'movie', title: 'Inception', release_date: '2010-07-16' }],
        })
      }
      if (/game of thrones/iu.test(query)) {
        return json(200, {
          results: [{ id: 1399, media_type: 'tv', name: 'Game of Thrones', first_air_date: '2011-04-17' }],
        })
      }
      return json(200, { results: [] })
    }
    if (path === '/api/mirrors/tmdb/movie/27205') {
      return json(200, {
        id: 27205,
        title: 'Inception',
        release_date: '2010-07-16',
        runtime: 148,
        genres: [],
        external_ids: { imdb_id: 'tt1375666' },
      })
    }
    if (path === '/api/mirrors/tmdb/tv/1399') {
      return json(200, {
        id: 1399,
        name: 'Game of Thrones',
        first_air_date: '2011-04-17',
        genres: [],
        external_ids: { imdb_id: 'tt0944947' },
      })
    }
    if (path === '/api/mirrors/tmdb/tv/1399/season/1') {
      return json(200, {
        id: 3624,
        name: 'Season 1',
        season_number: 1,
        episodes: [{ id: 63056, season_number: 1, episode_number: 1, name: 'Winter Is Coming', runtime: 62 }],
      })
    }
    if (path.startsWith('/api/mirrors/tmdb/genre/')) return json(200, { genres: [] })
    if (path === '/api/music/albums') {
      return json(200, albumSearch(url))
    }
    if (path === '/api/lookup/batch-reads' && req.method === 'POST') {
      const { requests } = JSON.parse(await readBody(req)) as { requests: { path: string }[] }
      batches.push(requests.map(({ path: read }) => read))
      return json(201, {
        responses: requests.map(({ path: read }) => {
          const read_url = new URL(read, outsideOrigin)
          const body = decodeURIComponent(read_url.pathname) === '/api/music/albums' ? albumSearch(read_url) : null
          return { status: body ? 200 : 404, etag: null, maxAge: 0, body }
        }),
      })
    }
    if (path === `/api/music/albums/${ALBUM_ID}` || path === `/api/music/albums/mb-${RELEASE_GROUP}`) {
      const edition = { mbid: RELEASE, title: 'OK Computer', date: '1997-05-21', country: null, status: 'Official' }
      return json(200, {
        airmetaId: ALBUM_ID,
        identity: { id: ALBUM_ID, aliases: [`mb-${RELEASE_GROUP}`] },
        requestedId: path.slice('/api/music/albums/'.length),
        releaseGroup: RELEASE_GROUP,
        title: 'OK Computer',
        aliases: [],
        disambiguation: null,
        artist: 'Radiohead',
        artists: [{ airmetaId: ARTIST_ID, mbid: ARTIST, name: 'Radiohead', joinPhrase: '' }],
        firstReleaseDate: '1997-05-21',
        primaryType: 'Album',
        secondaryTypes: [],
        genres: ['alternative rock'],
        preferredRelease: { ...edition, barcode: null, formats: ['CD'] },
        editions: [edition],
        discs: [{ discNumber: 1, title: null, format: 'CD' }],
        tracks: [
          {
            discNumber: 1,
            position: 1,
            title: 'Airbag',
            length: 284_000,
            recording: '11111111-1111-4111-8111-111111111111',
            airmetaId: '01a27b53-b461-7caa-a89c-92572d2c3d23',
          },
        ],
        imageUrl: null,
        thumbnailUrl: null,
        fallbackImageUrl: null,
        backImageUrl: null,
        degraded: false,
      })
    }
    if (path === '/api/book/works') {
      const items = (url.searchParams.get('q') ?? '').startsWith('Dune') ? [BOOK_WORK] : []
      return json(200, { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } })
    }
    if (
      path === `/api/book/works/${BOOK_WORK.airmetaId}` ||
      path === '/api/book/works/OL893415W' ||
      path === '/api/book/works/ol-OL893415W'
    ) {
      return json(200, {
        ...BOOK_WORK,
        requestedId: path.slice('/api/book/works/'.length),
        identity: { id: BOOK_WORK.airmetaId, aliases: ['ol-OL893415W'] },
        degraded: false,
        originalTitle: null,
        description: null,
        subjects: ['Science fiction'],
        thumbnailUrl: null,
        pages: 412,
        publisher: null,
        series: null,
        translators: [],
        rating: null,
        editions: [],
      })
    }
    res.writeHead(404)
    res.end('not found')
  })
  return { batches, release }
}

test('scanning a storage starts in one click and files every media kind under its root [spec: library/scan-one-click]', async ({
  page,
  request,
  stack,
}) => {
  const { batches, release: releaseOutside } = serveScanUpstreams(stack.outside, stack.outsideOrigin)
  try {
    const created = await request.post('/api/storages', {
      data: {
        name: 'Scan S3',
        kind: 's3',
        endpoint: `${stack.outsideOrigin}/s3`,
        bucket: 'media',
        prefix: 'Airtrove',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_SCAN', secretAccessKey: 'SECRET_SCAN' },
      },
    })
    expect(created.status(), await created.text()).toBe(201)
    const storage = (await created.json()) as { id: string }

    await page.goto('/admin/storages')
    const card = page.getByRole('article', { name: 'Scan S3' })
    await expect(card).toBeVisible()
    await card.getByRole('button', { name: 'Scan', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(card.getByRole('link', { name: '1 not identified' })).toHaveAttribute(
      'href',
      `/admin/storages?match=1&storage=${storage.id}`,
      { timeout: 15_000 },
    )
    const details = page.getByRole('dialog', { name: 'Scan of Scan S3' })
    const openDetails = async () => {
      await card.getByRole('button', { name: /^More for/ }).click()
      await page.getByRole('menuitem', { name: 'Scan details' }).click()
    }
    await openDetails()
    await expect(details.getByText(/Added 4/)).toBeVisible()
    const metric = (label: string) =>
      details
        .locator('dl div')
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator('dd')
    await expect(metric('Unidentified')).toHaveText('1')
    await expect(metric('Failed')).toHaveText('1')

    const mediaKeys = async (path: string) => {
      const { items } = (await (await request.get(path)).json()) as { items: Array<{ mediaKey: string }> }
      return items.map((item) => item.mediaKey)
    }
    const unidentified = (await (await request.get(`/api/storage-scan-files?storageId=${storage.id}`)).json()) as {
      items: Array<{ path: string; collectionType: string }>
    }
    expect({
      movies: await mediaKeys('/api/library-titles?kind=movie'),
      series: await mediaKeys('/api/library-titles?kind=tv'),
      albums: await mediaKeys('/api/library-albums'),
      books: await mediaKeys('/api/library-books'),
      unidentified: unidentified.items.map((item) => [item.path, item.collectionType]),
    }).toEqual({
      movies: expect.arrayContaining(['tmdb:movie:27205']),
      series: expect.arrayContaining(['tmdb:tv:1399']),
      albums: expect.arrayContaining([`airmeta:album:${ALBUM_ID}`]),
      books: expect.arrayContaining([`airmeta:book:${BOOK_WORK.airmetaId}`]),
      unidentified: [['Airtrove/Movies/Mystery Home Video.mkv', 'movies']],
    })
    const searched = batches.flat().map((read) => new URL(read, stack.outsideOrigin))
    expect(
      searched.map((read) => [read.pathname, read.searchParams.get('q'), read.searchParams.get('artistName')]),
    ).toEqual([['/api/music/albums', 'OK Computer', 'Radiohead']])
    await page.keyboard.press('Escape')
    await expect(details).toHaveCount(0)
    await card.getByRole('button', { name: 'Scan', exact: true }).click()
    await expect(card.getByRole('button', { name: 'Scan', exact: true })).toBeEnabled({ timeout: 15_000 })
    await openDetails()
    await expect(metric('Skipped')).toHaveText('4', { timeout: 15_000 })
    expect(batches.flat()).toHaveLength(1)
    await expect(card.getByText('1 not identified')).toBeVisible()
  } finally {
    await releaseOutside()
  }
})

test('edits custom media directories and previews them in Routing rules [spec: storages/routing-and-edit-ui]', async ({
  page,
  request,
  stack,
}) => {
  const created = await request.post('/api/storages', {
    data: {
      name: 'Media Vault',
      kind: 's3',
      endpoint: `${stack.outsideOrigin}/s3`,
      bucket: 'media',
      prefix: 'Airtrove',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_EDIT', secretAccessKey: 'SECRET_EDIT' },
    },
  })
  expect(created.status(), await created.text()).toBe(201)

  await page.goto('/admin/storages')
  const card = page.getByRole('article', { name: 'Media Vault' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: /^More for/ }).click()
  await page.getByRole('menuitem', { name: 'Edit storage' }).click()
  await expect(page.getByText('Basics & status')).toBeVisible()
  await page.getByRole('button', { name: /Media folders/i }).click()
  await page.getByLabel('Movies').fill('Cinema')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('link', { name: 'Routing rules' }).click()
  await expect(page.getByText('Media Vault › /Airtrove/Cinema/...')).toBeVisible()
  await expect(page.getByText('Target storage for audiobook downloads')).toBeVisible()
})
