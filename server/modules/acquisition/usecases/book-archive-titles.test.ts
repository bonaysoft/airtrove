import { bookKey, createBookLibraryKind } from '@server/modules/library'
import { getBook } from '@server/modules/metadata'
import { bookWork } from '@server/test-support/composed-books'
import { describe, expect, it } from 'vitest'
import { planArchive } from './archive'
import type { Deps } from './deps'
import { createBookAcquisitionKind } from './kinds/book'

const HLM_ID = '01a27d5f-3afe-7a2c-bd26-801342ebf47a'
const HLM_KEY = `airmeta:book:${HLM_ID}`

function hlmWork() {
  return bookWork({
    requestedId: HLM_ID,
    airmetaId: HLM_ID,
    title: 'Hong lou meng',
    originalTitle: 'Hong lou meng',
    authors: [
      {
        airmetaId: 'ol-OL333A',
        id: 'OL333A',
        name: 'Tsʻao, Hsüeh-chʻin.',
        names: [{ value: 'Cao Xueqin', locale: null, primary: true }],
      },
    ],
    firstPublishYear: 1900,
    editions: [
      ...Array.from({ length: 5 }, (_, index) => ({
        key: `hlm-zh-${index}`,
        title: '紅樓夢',
        year: null,
        isbn13: null,
        language: 'chi',
      })),
      ...Array.from({ length: 40 }, (_, index) => ({
        key: `hlm-main-${index}`,
        title: 'Hong lou meng',
        year: null,
        isbn13: null,
        language: 'chi',
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        key: `hlm-en-${index}`,
        title: 'Dream of the red chamber',
        year: null,
        isbn13: null,
        language: 'eng',
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        key: `hlm-en-the-${index}`,
        title: 'The dream of the red chamber',
        year: null,
        isbn13: null,
        language: 'eng',
      })),
      { key: 'hlm-monkey', title: 'Monkey', year: null, isbn13: null, language: 'eng' },
      ...Array.from({ length: 2 }, (_, index) => ({
        key: `hlm-vol-${index}`,
        title: '紅樓夢 第16冊',
        year: null,
        isbn13: null,
        language: 'chi',
      })),
    ],
  })
}

function fixture() {
  const deps = {
    composedBooks: {
      read: async () => hlmWork(),
    },
    libraryCatalog: {
      find: async () => null,
      describe: async () => [],
    },
  } as unknown as Deps
  const library = createBookLibraryKind({ book: (readDeps, mediaKey) => getBook(readDeps, mediaKey) })
  const acquisition = createBookAcquisitionKind(library)
  return { deps, library, acquisition }
}

const dirs = { music: 'Library/Records', ebook: 'Library/Books', audiobook: 'Library/Spoken' }
const placedPath = 'Library/Books/Tsʻao, Hsüeh-chʻin/Hong lou meng - Tsʻao, Hsüeh-chʻin (1900).epub'

describe('a book catalogued under a romanized title [spec: requests/romanized-book-titles]', () => {
  it('archives a download by its real titles and refuses an odd edition or another author [spec: requests/romanized-book-titles] [spec: requests/loose-edition-title]', async () => {
    const { deps, library, acquisition } = fixture()
    const work = await acquisition.archiveSubject(deps, {
      id: 'download-1',
      resourceKey: HLM_KEY,
      spec: { title: 'Cao Xueqin - The Dream of the Red Chamber.epub', category: 'media:ebook' },
    })
    if (!work) throw new Error('Expected a book archive work')
    const plan = (path: string) => planArchive([{ path, sizeBytes: 100, fileIdx: 0 }], work, dirs)

    const english = plan('Cao Xueqin - The Dream of the Red Chamber.epub')
    expect(english.placements.map(({ path }) => path)).toEqual([placedPath])
    expect(english.leftOut).toEqual([])

    const chinese = plan('紅樓夢 - Cao Xueqin.epub')
    expect(chinese.placements.map(({ path }) => path)).toEqual([placedPath])
    expect(chinese.leftOut).toEqual([])

    for (const name of [
      'Cao Xueqin - Monkey.epub',
      'Cao Xueqin - 紅樓夢 第16冊.epub',
      'Dream of the Red Chamber - Other Author.epub',
    ]) {
      const refused = plan(name)
      expect(refused.placements, name).toEqual([])
      expect(refused.leftOut, name).toEqual([{ path: name, reason: 'not-this-book' }])
    }

    const [placement] = english.placements
    if (!placement) throw new Error('Expected a placed file')
    const filed = await library.locate(deps, {
      from: 'download',
      file: {
        downloadId: 'download-1',
        mediaKey: HLM_KEY,
        releaseTitle: 'Cao Xueqin - The Dream of the Red Chamber.epub',
        infoHash: null,
        storageId: 'storage-1',
        objectKey: placement.path,
        fileName: placement.fileName,
        contentType: placement.contentType,
        sizeBytes: 100,
        fileIdx: 0,
        category: 'media:ebook',
      },
    })
    expect(filed?.items[0]).toMatchObject({ key: bookKey(HLM_KEY, 'ebook'), card: { title: 'Hong lou meng' } })
  })

  it('searches an audiobook by the same three real titles with the audiobook search shape [spec: requests/romanized-book-titles]', async () => {
    const { deps, acquisition } = fixture()
    const plan = await acquisition.searchPlan(
      deps,
      { mediaKey: HLM_KEY, seasonNumber: null },
      { bookFormat: 'audiobook' },
    )
    expect(plan.target).toMatchObject({ kind: 'book', bookFormat: 'audiobook' })
    const extras = plan.inputs.filter((input) => !input.broadFallback).slice(1)
    expect(extras.map(({ query }) => query)).toEqual(['红楼梦', 'Dream of the red chamber', '紅樓夢'])
    for (const input of extras) {
      expect(input).toMatchObject({
        alternateName: true,
        searchType: 'search',
        categories: [3030],
        intent: { kind: 'audiobook' },
      })
    }
    expect(plan.inputs.at(-1)).toMatchObject({
      query: 'Hong lou meng Tsʻao, Hsüeh-chʻin. audiobook',
      searchType: 'search',
      broadFallback: true,
    })
  })
})
