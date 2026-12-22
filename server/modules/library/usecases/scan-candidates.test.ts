import { MetadataBusyError } from '@server/kernel/errors'
import { type ComposedMusicSearch, MusicProviderError, type MusicSearchInput } from '@server/modules/metadata'
import { createAirMetaBooks } from '@server/modules/metadata/gateways/airmeta-books'
import {
  createAirMetaMusicAlbumBatch,
  createAirMetaMusicSearch,
} from '@server/modules/metadata/gateways/airmeta-music-search'
import { createMetadataCloud } from '@server/modules/metadata/gateways/metadata-cloud'
import { bookWork } from '@server/test-support/composed-books'
import { describe, expect, it, vi } from 'vitest'
import { folderOf } from '../domain/scan-path'
import type { LibraryKindDeps, ScanMemo } from './kinds/kind'
import { prefetchCandidates, type ScannedFile, scanCandidates } from './scan-candidates'

const okComputer = {
  albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
  title: 'OK Computer',
  names: [{ value: 'OK Computer', primary: true }],
  artist: 'Radiohead',
  artists: [{ name: 'Radiohead' }],
  releaseYear: '1997',
}
const unknownAlbum = {
  albumId: 'mb-unknown-release-group',
  title: 'Unknown Album',
  artist: 'Nobody',
  artists: [{ name: 'Nobody' }],
  releaseYear: null,
}

const page = (results: readonly unknown[]) => ({ results, page: 1, totalResults: results.length, totalPages: 1 })

const guess = (title: string, creator: string | null) => ({
  title,
  creator,
  year: null,
  seasonNumber: null,
  episodeNumber: null,
})

const musicFile = (path: string, found = guess('OK Computer', 'Radiohead')): ScannedFile => ({
  collectionType: 'music',
  path,
  guess: found,
})

const files = [
  musicFile('Airtrove/Music/Radiohead/OK Computer/01 Airbag.flac'),
  musicFile('Airtrove/Music/Radiohead/OK Computer/02 Paranoid Android.flac'),
  musicFile('Airtrove/Music/Nobody/Unknown Album/01 Song.flac', guess('Unknown Album', 'Nobody')),
]

const keyOf = (file: ScannedFile) => `music:${folderOf(file.path)}/`
const noArtist = (_name: string) => ({ items: [], degraded: false })

function depsWith({
  batched,
  albums,
}: {
  batched: (inputs: readonly { q?: string; artist?: string }[]) => Promise<unknown[]>
  albums: (input: { q?: string; artist?: string }) => Promise<unknown>
}) {
  const deps = {
    composedMusicSearch: { albums: vi.fn(albums), artists: vi.fn(noArtist), songs: vi.fn() },
    musicSearchBatch: {
      albums: vi.fn(batched),
      artists: vi.fn(async (names: readonly string[]) => names.map(noArtist)),
    },
  }
  return deps
}

const libraryDeps = (deps: ReturnType<typeof depsWith>) => deps as unknown as LibraryKindDeps

describe('scan candidate prefetch [spec: library/scan-music-and-books]', () => {
  it('matches AirMeta names without changing album or book credits', async () => {
    const names = (value: string) => [{ value, locale: 'zh', primary: false, source: 'catalog' }]
    const pagination = { page: 1, pageSize: 10, total: 1, totalPages: 1 }
    const album = {
      releaseGroup: 'rg',
      airmetaId: 'mb-rg',
      title: 'Still Fantasy',
      names: names('依然范特西'),
      aliases: [],
      disambiguation: null,
      artist: 'Jay Chou',
      artists: [{ mbid: 'artist', airmetaId: 'mb-artist', name: 'Jay Chou', names: names('周杰倫') }],
    }
    const book = bookWork({
      title: 'Dune',
      localizedTitle: '沙丘',
      names: [...names('Dune'), ...names('沙丘魔堡')],
      authors: [{ airmetaId: 'ol-OL1A', id: 'OL1A', name: 'Frank Herbert', names: names('弗兰克·赫伯特') }],
    })
    const deps = {
      composedMusicSearch: createAirMetaMusicSearch(undefined, async () =>
        Response.json({ items: [album], pagination }),
      ),
      composedBooks: createAirMetaBooks(undefined, async () => Response.json({ items: [book], pagination })),
    } as unknown as LibraryKindDeps
    expect(await scanCandidates(deps, musicFile('01.flac', guess('依然范特西', '周杰伦')))).toMatchObject([
      { best: true, reason: 'title_and_creator', album: { title: 'Still Fantasy', artists: [{ name: 'Jay Chou' }] } },
    ])
    expect(
      await scanCandidates(deps, {
        collectionType: 'books',
        path: '沙丘魔堡.epub',
        guess: guess('沙丘魔堡', '弗兰克·赫伯特'),
      }),
    ).toMatchObject([{ best: true, reason: 'title_and_creator', book: { title: '沙丘', authors: ['Frank Herbert'] } }])
  })

  it('matches a file by the ISBN of a Douban-only book AirMeta answers degraded [spec: library/scan-music-and-books]', async () => {
    const isbn = '9787530210291'
    const book = bookWork({
      airmetaId: '01a27b62-3357-7afc-a8f4-40381b5ded59',
      work: null,
      requestedId: `isbn:${isbn}`,
      degraded: true,
      title: '1984',
      originalTitle: 'Nineteen Eighty-Four',
      authors: [{ airmetaId: '01a27d5f-3a1d-7d8d-8dc8-c31638179336', id: null, name: '[英] 乔治·奥威尔' }],
      isbns13: [isbn],
    })
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input))
      if (pathname === `/api/book/works/isbn%3A${isbn}`) return Response.json(book)
      if (pathname === '/api/book/works')
        return Response.json({ items: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 1 } })
      throw new Error(`Unexpected AirMeta read: ${pathname}`)
    })
    const deps = { composedBooks: createAirMetaBooks('https://airmeta.test', fetch) } as unknown as LibraryKindDeps
    const candidates = await scanCandidates(deps, {
      collectionType: 'books',
      path: `Books/1984 [${isbn}].epub`,
      guess: guess('1984', null),
    })
    expect(candidates).toMatchObject([
      {
        kind: 'book',
        reason: 'isbn',
        best: true,
        book: { mediaKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59', title: '1984' },
      },
    ])
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([`/api/book/works/isbn%3A${isbn}`])
  })

  it('keeps different ISBNs in a chapter folder separate', async () => {
    const read = vi.fn(async (_kind: string, path: string) => {
      const work = path.endsWith('3593') ? 'OL1W' : 'OL2W'
      return bookWork({ airmetaId: `ol-${work}`, work })
    })
    const deps = { composedBooks: { read } } as unknown as LibraryKindDeps
    const memo: ScanMemo = new Map()
    for (const [isbn, work] of [
      ['9780441013593', 'OL1W'],
      ['9780140328721', 'OL2W'],
    ]) {
      const file = {
        collectionType: 'books' as const,
        path: `Audiobooks/Parts/01 [${isbn}].mp3`,
        guess: guess('Parts', null),
      }
      expect(await scanCandidates(deps, file, memo)).toMatchObject([
        { reason: 'isbn', book: { mediaKey: `airmeta:book:ol-${work}` } },
      ])
    }
  })

  it('reads a page’s album folders in one batch, and each folder gets the candidates its own search gives', async () => {
    const answers = (input: { q?: string }) => page(input.q === 'OK Computer' ? [okComputer] : [unknownAlbum])
    const deps = depsWith({
      batched: async (inputs) => inputs.map(answers),
      albums: async (input) => answers(input),
    })
    const memo: ScanMemo = new Map()

    await prefetchCandidates(libraryDeps(deps), files, memo)

    expect(deps.musicSearchBatch.albums.mock.calls).toEqual([
      [
        [
          { q: 'OK Computer', page: 1, pageSize: 10, artist: 'Radiohead' },
          { q: 'Unknown Album', page: 1, pageSize: 10, artist: 'Nobody' },
        ],
      ],
    ])
    expect(deps.composedMusicSearch.albums).not.toHaveBeenCalled()
    expect([...memo.keys()]).toEqual([keyOf(files[0]!), keyOf(files[2]!)])

    const oneAtATime = depsWith({ batched: async () => [], albums: async (input) => answers(input) })
    for (const file of files) {
      expect(await memo.get(keyOf(file))).toEqual(await scanCandidates(libraryDeps(oneAtATime), file))
    }
  })

  it('asks AirMeta once per twenty album folders, however many albums the page holds [spec: library/scan-music-and-books]', async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const { requests } = JSON.parse(String(init?.body)) as { requests: { path: string }[] }
      return Response.json(
        {
          responses: requests.map(({ path }) => ({
            status: 200,
            body: {
              items: [
                {
                  releaseGroup: new URL(path, 'https://airmeta.test').searchParams.get('q'),
                  airmetaId: `mb-${new URL(path, 'https://airmeta.test').searchParams.get('q')?.replace(/\W/g, '')}`,
                  title: new URL(path, 'https://airmeta.test').searchParams.get('q'),
                  names: [],
                  aliases: [],
                  disambiguation: null,
                  artist: 'Artist',
                  artists: [{ mbid: 'artist', airmetaId: 'mb-artist', name: 'Artist' }],
                  firstReleaseDate: '1997-05-21',
                  primaryType: 'album',
                  secondaryTypes: [],
                  imageUrl: null,
                  thumbnailUrl: null,
                  fallbackImageUrl: null,
                },
              ],
              pagination: { page: 1, total: 1, totalPages: 1 },
              degraded: false,
            },
          })),
        },
        { status: 201 },
      )
    })
    const single = { albums: vi.fn(async () => page([])), artists: vi.fn(), songs: vi.fn() }
    const deps = {
      composedMusicSearch: single,
      musicSearchBatch: createAirMetaMusicAlbumBatch(createMetadataCloud('https://airmeta.test', fetch)),
    } as unknown as LibraryKindDeps
    const many = Array.from({ length: 25 }, (_, index) =>
      musicFile(`Airtrove/Music/Artist/Album ${index}/01 Track.flac`, guess(`Album ${index}`, 'Artist')),
    )
    const memo: ScanMemo = new Map()

    await prefetchCandidates(deps, many, memo)

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).requests.length as number)).toEqual([
      20, 5,
    ])
    expect(single.albums).not.toHaveBeenCalled()
    expect(memo.size).toBe(25)
  })

  it('asks again without the artist when the batch found no album by that artist', async () => {
    const answers = (input: { artist?: string }) => page(input.artist ? [] : [unknownAlbum])
    const deps = depsWith({
      batched: async (inputs) => inputs.map(answers),
      albums: async (input) => answers(input),
    })
    const memo: ScanMemo = new Map()

    await prefetchCandidates(libraryDeps(deps), [files[2]!], memo)

    expect(deps.musicSearchBatch.albums.mock.calls.map(([inputs]) => inputs)).toEqual([
      [{ q: 'Unknown Album', page: 1, pageSize: 10, artist: 'Nobody' }],
      [{ q: 'Unknown Album', page: 1, pageSize: 10 }],
    ])
    const oneAtATime = depsWith({ batched: async () => [], albums: async (input) => answers(input) })
    expect(await memo.get(keyOf(files[2]!))).toEqual(await scanCandidates(libraryDeps(oneAtATime), files[2]!))
  })

  it('reads one folder at a time when the batch could not read it, and keeps the rest of the page', async () => {
    const deps = depsWith({
      batched: async () => [null, page([unknownAlbum])],
      albums: async () => page([okComputer]),
    })
    const memo: ScanMemo = new Map()

    await prefetchCandidates(libraryDeps(deps), [files[0]!, files[2]!], memo)

    expect(deps.composedMusicSearch.albums.mock.calls.map(([input]) => input)).toEqual([
      { q: 'OK Computer', page: 1, pageSize: 10, artist: 'Radiohead' },
    ])
    expect([...memo.keys()]).toEqual([keyOf(files[0]!), keyOf(files[2]!)])
    expect(await memo.get(keyOf(files[0]!))).toEqual([
      expect.objectContaining({ best: true, album: expect.objectContaining({ title: 'OK Computer' }) }),
    ])
  })

  it('shares one failed lookup across tracks on the same page', async () => {
    const deps = depsWith({
      batched: async () => [null],
      albums: async () => Promise.reject(new MusicProviderError('Music search could not be read (502)', 502, 'X')),
    })
    const memo: ScanMemo = new Map()

    await expect(prefetchCandidates(libraryDeps(deps), [files[0]!], memo)).resolves.toBeUndefined()
    expect(memo.size).toBe(1)
    await expect(scanCandidates(libraryDeps(deps), files[0]!, memo)).rejects.toThrow('502')
  })

  it('stops the page for the catalog to clear when a folder’s own search finds it busy [spec: metadata/busy-pauses-background-work]', async () => {
    const busy = new MetadataBusyError(60)
    const deps = depsWith({ batched: async () => [null], albums: async () => Promise.reject(busy) })

    await expect(prefetchCandidates(libraryDeps(deps), [files[0]!], new Map())).rejects.toBe(busy)
  })
})

describe('album search answered degraded [spec: library/scan-degraded-album-search]', () => {
  const albumRow = {
    releaseGroup: 'b1392450-e666-3926-a536-22c65f834433',
    airmetaId: 'mb-b1392450-e666-3926-a536-22c65f834433',
    title: 'OK Computer',
    names: [{ value: 'OK Computer', primary: true }],
    aliases: [],
    disambiguation: null,
    artist: 'Radiohead',
    artists: [{ mbid: 'artist', airmetaId: 'mb-artist', name: 'Radiohead' }],
    releaseStatuses: ['Official'],
    primaryType: 'album',
    secondaryTypes: [],
    firstReleaseDate: '1997-05-21',
    imageUrl: null,
    thumbnailUrl: null,
    fallbackImageUrl: null,
  }
  const pagination = (total: number) => ({ page: 1, pageSize: 10, total, totalPages: total ? 1 : 0 })

  function search(fetch: typeof globalThis.fetch) {
    return {
      composedMusicSearch: createAirMetaMusicSearch('https://airmeta.test', fetch),
    } as unknown as LibraryKindDeps
  }

  it('files a track when the search page is degraded but lists the album', async () => {
    const fetch = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname === '/api/music/albums'
        ? Response.json({
            items: [albumRow],
            external: [{ source: 'netease', id: '1', title: 'Another', artist: 'Somebody' }],
            pagination: pagination(1),
            degraded: true,
          })
        : Response.json({ items: [], pagination: pagination(0), degraded: false }),
    )

    expect(await scanCandidates(search(fetch), musicFile('OK Computer/01 Airbag.flac'))).toMatchObject([
      { best: true, album: { albumId: albumRow.airmetaId } },
    ])
  })

  it('prefetches a degraded batch answer that lists the album without asking again', async () => {
    const degraded = { ...page([okComputer]), degraded: true }
    const deps = depsWith({
      batched: async (inputs) => inputs.map(() => degraded),
      albums: async () => page([okComputer]),
    })
    const memo: ScanMemo = new Map()

    await prefetchCandidates(libraryDeps(deps), [files[0]!], memo)

    expect(deps.composedMusicSearch.albums).not.toHaveBeenCalled()
    expect(await memo.get(keyOf(files[0]!))).toMatchObject([{ best: true }])
  })

  it('keeps a degraded answer that names no album incomplete', async () => {
    const fetch = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname === '/api/music/albums'
        ? Response.json({
            items: [],
            external: [{ source: 'netease', id: '1', title: 'OK Computer', artist: 'Radiohead' }],
            pagination: pagination(0),
            degraded: true,
          })
        : Response.json({ items: [], pagination: pagination(0), degraded: false }),
    )

    await expect(scanCandidates(search(fetch), musicFile('OK Computer/01 Airbag.flac'))).rejects.toThrow(
      'Incomplete album search.',
    )
  })

  it('keeps a degraded artist answer that lists no artist incomplete', async () => {
    const fetch = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname === '/api/music/artists'
        ? Response.json({ items: [], pagination: pagination(0), degraded: true })
        : Response.json({ items: [], external: [], pagination: pagination(0), degraded: false }),
    )

    await expect(scanCandidates(search(fetch), musicFile('Radiohead/OK Computer/01 Airbag.flac'))).rejects.toThrow(
      'Incomplete artist search.',
    )
  })

  it('finds the artist when the degraded artist page still lists them', async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/music/artists')
        return Response.json({
          items: [{ mbid: 'artist', airmetaId: 'mb-artist', name: 'Radiohead', names: [] }],
          pagination: pagination(1),
          degraded: true,
        })
      if (url.searchParams.get('artistMbid'))
        return Response.json({ items: [albumRow], external: [], pagination: pagination(1), degraded: false })
      return Response.json({ items: [], external: [], pagination: pagination(0), degraded: false })
    })
    const deps = search(fetch)

    expect(await scanCandidates(deps, musicFile('Radiohead/OK Computer/01 Airbag.flac'))).toMatchObject([
      { best: true, album: { albumId: albumRow.airmetaId } },
    ])

    const composed = deps.composedMusicSearch as ComposedMusicSearch
    const batch = {
      albums: async (inputs: readonly MusicSearchInput[]) => Promise.all(inputs.map((input) => composed.albums(input))),
      artists: async (names: readonly string[]) => Promise.all(names.map((name) => composed.artists(name))),
    }
    const memo: ScanMemo = new Map()
    await prefetchCandidates(
      { ...deps, musicSearchBatch: batch } as LibraryKindDeps,
      [musicFile('Radiohead/OK Computer/01 Airbag.flac')],
      memo,
    )
    expect(await memo.get(keyOf(musicFile('Radiohead/OK Computer/01 Airbag.flac')))).toMatchObject([
      { best: true, album: { albumId: albumRow.airmetaId } },
    ])
  })
})

describe('album folders named by another name of the artist or album [spec: library/scan-album-by-catalog-names]', () => {
  const jayChou = 'a223958d-5c56-4b2c-a30a-87e357bc121b'
  const beatles = 'b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d'
  const pagination = (total: number) => ({ page: 1, pageSize: 10, total, totalPages: 1 })
  const writing = (value: string) => ({ value, locale: null, primary: null, source: 'musicbrainz' })
  const artistRow = (mbid: string, name: string, others: string[]) => ({
    mbid,
    airmetaId: `mb-${mbid}`,
    name,
    names: [name, ...others].map(writing),
    type: 'Person',
    country: null,
    disambiguation: null,
  })
  const albumRow = (
    releaseGroup: string,
    title: string,
    credit: { mbid: string; name: string; others: string[] },
    aliases: string[] = [],
  ) => ({
    releaseGroup,
    airmetaId: `mb-${releaseGroup}`,
    title,
    names: [writing(title)],
    aliases: aliases.map((name) => ({ name, locale: 'fr', primary: false, type: 'Release group name' })),
    disambiguation: null,
    artist: credit.name,
    artists: [
      {
        mbid: credit.mbid,
        airmetaId: `mb-${credit.mbid}`,
        name: credit.name,
        names: [credit.name, ...credit.others].map(writing),
      },
    ],
    releaseStatuses: ['Official'],
    primaryType: 'album',
    secondaryTypes: [],
    firstReleaseDate: '2001-09-14',
  })
  const jay = { mbid: jayChou, name: '周杰倫', others: ['周杰伦', 'Jay Chou'] }
  const theBeatles = { mbid: beatles, name: 'The Beatles', others: [] }
  const artists: Record<string, ReturnType<typeof artistRow>[]> = {
    'Jay Chou': [
      artistRow('5f6ab0a1-0000-4000-8000-000000000001', 'Jay', []),
      artistRow(jayChou, '周杰倫', jay.others),
    ],
    'The Beatles': [artistRow(beatles, 'The Beatles', [])],
    Nobody: [artistRow('5f6ab0a1-0000-4000-8000-000000000002', 'Somebody', [])],
  }
  const scoped: Record<string, ReturnType<typeof albumRow>[]> = {
    [`mb-${jayChou}:范特西`]: [albumRow('rg-fantasy', '范特西', jay)],
    [`mb-${beatles}:Le Double Blanc`]: [albumRow('rg-white', 'The Beatles', theBeatles, ['Le Double Blanc'])],
    [`mb-${beatles}:Le Disque Rouge`]: [albumRow('rg-white', 'The Beatles', theBeatles, ['Le Double Blanc'])],
  }

  function airMeta() {
    const reads: string[] = []
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      reads.push(`${url.pathname}?${url.searchParams}`)
      const q = url.searchParams.get('q') ?? ''
      if (url.pathname === '/api/music/artists') {
        const items = artists[q] ?? []
        return Response.json({ items, pagination: pagination(items.length), degraded: false })
      }
      const mbid = url.searchParams.get('artistMbid')
      const items = mbid ? (scoped[`${mbid}:${q}`] ?? []) : []
      return Response.json({ items, external: [], pagination: pagination(items.length), degraded: false })
    })
    const deps = { composedMusicSearch: createAirMetaMusicSearch('https://airmeta.test', fetch) }
    return { deps: deps as unknown as LibraryKindDeps, reads }
  }

  it('files a folder that credits the artist by an alias on that artist’s album', async () => {
    const { deps, reads } = airMeta()

    expect(await scanCandidates(deps, musicFile('Jay Chou/范特西/01.flac', guess('范特西', 'Jay Chou')))).toMatchObject(
      [{ best: true, reason: 'title_and_creator', album: { albumId: 'mb-rg-fantasy', artist: '周杰倫' } }],
    )
    expect(reads).toEqual([
      '/api/music/albums?page=1&pageSize=10&q=%E8%8C%83%E7%89%B9%E8%A5%BF&artistName=Jay+Chou',
      '/api/music/artists?q=Jay+Chou&pageSize=20',
      `/api/music/albums?page=1&pageSize=10&q=%E8%8C%83%E7%89%B9%E8%A5%BF&artistMbid=mb-${jayChou}`,
    ])
  })

  it('files a folder that names the album by one of its aliases', async () => {
    const { deps } = airMeta()

    expect(
      await scanCandidates(
        deps,
        musicFile('The Beatles/Le Double Blanc/01.flac', guess('Le Double Blanc', 'The Beatles')),
      ),
    ).toMatchObject([{ best: true, album: { albumId: 'mb-rg-white', title: 'The Beatles' } }])
  })

  it('keeps unidentified a folder whose title is neither a title nor an alias of the artist’s albums', async () => {
    const { deps, reads } = airMeta()

    const found = await scanCandidates(
      deps,
      musicFile('The Beatles/Le Disque Rouge/01.flac', guess('Le Disque Rouge', 'The Beatles')),
    )

    expect(found).toMatchObject([{ best: false, album: { albumId: 'mb-rg-white' } }])
    expect(reads).toContain(`/api/music/albums?page=1&pageSize=10&q=Le+Disque+Rouge&artistMbid=mb-${beatles}`)
  })

  it('searches by title alone when the credited name is none of the catalog artist’s names', async () => {
    const { deps, reads } = airMeta()

    expect(await scanCandidates(deps, musicFile('Nobody/Song/01.flac', guess('Song', 'Nobody')))).toEqual([])
    expect(reads).toEqual([
      '/api/music/albums?page=1&pageSize=10&q=Song&artistName=Nobody',
      '/api/music/artists?q=Nobody&pageSize=20',
      '/api/music/albums?page=1&pageSize=10&q=Song',
    ])
  })

  it('looks each credited name up once for a page of folders, in one batch', async () => {
    const { deps: single } = airMeta()
    const search = (single as unknown as { composedMusicSearch: ComposedMusicSearch }).composedMusicSearch
    const batch = {
      albums: vi.fn(async (inputs: readonly MusicSearchInput[]) =>
        Promise.all(inputs.map((input) => search.albums(input))),
      ),
      artists: vi.fn(async (names: readonly string[]) => Promise.all(names.map((name) => search.artists(name)))),
    }
    const deps = { ...single, musicSearchBatch: batch } as unknown as LibraryKindDeps
    const folders = [
      musicFile('The Beatles/Le Double Blanc/01.flac', guess('Le Double Blanc', 'The Beatles')),
      musicFile('The Beatles/Le Disque Rouge/01.flac', guess('Le Disque Rouge', 'The Beatles')),
    ]
    const memo: ScanMemo = new Map()

    await prefetchCandidates(deps, folders, memo)

    expect(batch.artists.mock.calls).toEqual([[['The Beatles']]])
    expect(batch.albums.mock.calls.map(([inputs]) => inputs.map(({ artistId }) => artistId))).toEqual([
      [undefined, undefined],
      [`mb-${beatles}`, `mb-${beatles}`],
    ])
    expect(await memo.get(keyOf(folders[0]!))).toMatchObject([{ best: true, album: { albumId: 'mb-rg-white' } }])
    expect(await memo.get(keyOf(folders[1]!))).toMatchObject([{ best: false }])
  })
})
