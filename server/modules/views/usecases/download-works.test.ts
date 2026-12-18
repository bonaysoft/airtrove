import type { DownloadWorkSource } from '@server/modules/acquisition'
import { memoryItemCards } from '@server/test-support/item-cards'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { downloadWorks, worksOfDownloads } from './download-works'

function source(overrides: Partial<DownloadWorkSource> & Pick<DownloadWorkSource, 'id' | 'resourceKey'>) {
  return { name: '', label: null, request: null, ...overrides }
}

const ALBUM = 'airmeta:album:019ff41a-7da6-708f-8b05-44d4d0370001'
const SONG = 'airmeta:song:019ff41a-7da6-708f-8b05-44d4d0370002'
const BOOK = 'airmeta:book:019ff41a-7da6-708f-8b05-44d4d0370005'
const REQUESTED = 'airmeta:song:019ff41a-7da6-708f-8b05-44d4d0370003'

function view(id: string, type: string, title: string, creators: string[] = []) {
  return {
    id,
    type,
    mediaKey: null,
    seasonNumber: null,
    title,
    year: '2001',
    imageUrl: `https://img.test/${id}.jpg`,
    creators,
  }
}

function deps(): Deps {
  return {
    requestsRepo: { listByDownloads: vi.fn(async () => []) },
    itemCards: memoryItemCards([
      { kind: 'movie', id: 872585, title: '奥本海默', releaseYear: '2023', posterUrl: 'https://image.test/872585.jpg' },
      { kind: 'tv', id: 95396, title: '人生切割术', releaseYear: '2022', posterUrl: 'https://image.test/95396.jpg' },
    ]),
    libraryCatalog: {
      itemIdsOf: vi.fn(
        async (keys: string[]) =>
          new Map(
            keys.flatMap((key) =>
              key === ALBUM
                ? [[key, ['album']]]
                : key === SONG
                  ? [[key, ['song']]]
                  : key === BOOK
                    ? [[key, ['folder', 'book']]]
                    : [],
            ),
          ),
      ),
      views: vi.fn(
        async () =>
          new Map([
            ['album', view('album', 'MusicAlbum', 'Distance', ['Utada Hikaru'])],
            ['song', view('song', 'Audio', 'Lucky Day', ['Utada Hikaru', 'Shiina Ringo'])],
            ['folder', view('folder', 'Folder', 'Shelf')],
            ['book', view('book', 'Book', 'Matilda', ['Roald Dahl'])],
          ]),
      ),
    },
  } as never as Deps
}

describe('downloadWorks', () => {
  it('names and pictures a download with no request by the title it was started for, as Stremio starts them [spec: downloads/tasks/showing/started-from-stremio-shows-title]', async () => {
    const works = await downloadWorks(deps(), [
      source({ id: 'film', resourceKey: 'tmdb:movie:872585' }),
      source({ id: 'episode', resourceKey: 'tmdb:tv:95396', name: 'Severance.S02E07.2160p' }),
      source({ id: 'other', resourceKey: 'btih:abc' }),
    ])

    expect(works.get('film')).toMatchObject({
      kind: 'film',
      title: '奥本海默',
      year: '2023',
      imageUrl: 'https://image.test/872585.jpg',
      seasonNumber: null,
    })
    expect(works.get('episode')).toMatchObject({
      kind: 'episode',
      title: '人生切割术',
      year: '2022',
      imageUrl: 'https://image.test/95396.jpg',
      seasonNumber: 2,
      episodeNumber: 7,
    })
    expect(works.has('other')).toBe(false)
  })

  it('takes a book, an album or a song from the catalog, with its creators and picture', async () => {
    const works = await downloadWorks(deps(), [
      source({ id: 'album', resourceKey: ALBUM }),
      source({ id: 'song', resourceKey: SONG }),
      source({ id: 'book', resourceKey: BOOK }),
    ])

    expect(works.get('album')).toMatchObject({
      kind: 'album',
      title: 'Distance',
      creators: ['Utada Hikaru'],
      year: '2001',
    })
    expect(works.get('song')).toMatchObject({
      kind: 'song',
      title: 'Lucky Day',
      creators: ['Utada Hikaru', 'Shiina Ringo'],
      imageUrl: 'https://img.test/song.jpg',
    })
    expect(works.get('book')).toMatchObject({ kind: 'book', title: 'Matilda', creators: ['Roald Dahl'] })
  })

  it('names a work the catalog lacks by its request, else by what its release search named, else not at all', async () => {
    const display = { title: 'Requested Song', year: '2026', imageUrl: 'https://img.test/requested.jpg' }
    const works = await downloadWorks(deps(), [
      source({ id: 'requested', resourceKey: 'btih:x', request: { mediaKey: REQUESTED, seasonNumber: null, display } }),
      source({
        id: 'season',
        resourceKey: 'tmdb:tv:1',
        request: { mediaKey: 'tmdb:tv:1', seasonNumber: 3, display: { title: 'Show', year: null, imageUrl: null } },
      }),
      source({
        id: 'searched',
        resourceKey: 'airmeta:song:019ff41a-7da6-708f-8b05-44d4d0370004',
        label: { title: 'Marunouchi Sadistic', creators: ['Shiina Ringo'], imageUrl: null },
      }),
      source({ id: 'film', resourceKey: 'tmdb:movie:2', label: { title: 'Film', creators: [], imageUrl: null } }),
      source({
        id: 'untitled',
        resourceKey: 'tmdb:movie:3',
        request: { mediaKey: 'tmdb:movie:3', seasonNumber: null, display: { title: '', year: null, imageUrl: null } },
      }),
      source({ id: 'unknown', resourceKey: 'btih:y', label: { title: 'Loose file', creators: [], imageUrl: null } }),
    ])

    expect(works.get('requested')).toMatchObject({
      kind: 'song',
      mediaKey: REQUESTED,
      title: 'Requested Song',
      year: '2026',
    })
    expect(works.get('season')).toMatchObject({ kind: 'series', title: 'Show', seasonNumber: 3 })
    expect(works.get('searched')).toMatchObject({
      kind: 'song',
      title: 'Marunouchi Sadistic',
      creators: ['Shiina Ringo'],
    })
    expect(works.get('film')).toMatchObject({ kind: 'film', title: 'Film' })
    expect(works.has('untitled')).toBe(false)
    expect(works.has('unknown')).toBe(false)
  })
})

describe('worksOfDownloads', () => {
  it('reads the requests of the downloads once and names each by its own request', async () => {
    const d = deps()
    vi.mocked(d.requestsRepo.listByDownloads).mockResolvedValue([
      {
        id: 'req-1',
        mediaKey: REQUESTED,
        seasonNumber: null,
        display: { title: 'Requested Song', year: null, imageUrl: null },
      },
    ] as never)
    const record = (id: string, requestId: string | null, spec: object) =>
      ({ id, resourceKey: REQUESTED, requestId, resultName: null, spec }) as never

    const works = await worksOfDownloads(d, [
      record('dl-1', 'req-1', { title: 'release' }),
      record('dl-2', null, { work: { title: 'Labelled', creators: [], imageUrl: null } }),
    ])

    expect(d.requestsRepo.listByDownloads).toHaveBeenCalledWith(['dl-1', 'dl-2'])
    expect(works.get('dl-1')?.title).toBe('Requested Song')
    expect(works.get('dl-2')?.title).toBe('Labelled')
    expect(await worksOfDownloads(d, [])).toEqual(new Map())
  })
})
