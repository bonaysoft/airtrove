import { ResourceConflictError } from '@server/kernel/errors'
import { readMusicRecording } from '@server/modules/metadata'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import type { AcquisitionKind, SearchPlan } from './kinds'
import { releaseSearchPlan } from './release-search-plan'

vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
  readMusicRecording: vi.fn(),
}))

const SONG = 'airmeta:song:01a27d59-546a-7c3d-96a7-fd9f43c16cc0'
const ALBUM = 'airmeta:album:01a27d59-546a-7c3d-96a7-fd9f43c16cc1'

function kinds() {
  const planned: Array<{ id: string; work: unknown; wanted: unknown }> = []
  const placed: string[] = []
  const acquisition = (['video', 'music', 'book'] as const).map(
    (id) =>
      ({
        id,
        archiveSubject: async () => null,
        searchPlan: async (_deps, work, wanted) => {
          planned.push({ id, work, wanted })
          return { inputs: [] } as unknown as SearchPlan
        },
      }) satisfies AcquisitionKind,
  )
  const library = (['video', 'music', 'book'] as const).map((id) => ({
    id,
    itemOf: async (_deps: unknown, mediaKey: string) => {
      placed.push(mediaKey)
      return 'item'
    },
  }))
  const deps = { mediaKinds: { acquisition, library } } as unknown as Deps
  return { deps, planned, placed }
}

describe('the plan a search by hand asks', () => {
  it('asks a song by its title without a placeholder artist', async () => {
    vi.mocked(readMusicRecording).mockResolvedValue({
      mediaKey: SONG,
      title: '龍葵 — 千年等待',
      artists: [{ id: null, name: '[unknown]', joinPhrase: '' }],
      durationMs: 1000,
      album: { mediaKey: ALBUM },
    } as never)
    const plan = await releaseSearchPlan(kinds().deps, { mediaKey: SONG, target: 'music', seasonNumber: null })
    expect(plan.inputs[0]).toMatchObject({ query: '龍葵 — 千年等待' })
    expect(plan.target.subject?.creators).toEqual([])
  })

  it('refuses a song on no album, which nothing could file', async () => {
    vi.mocked(readMusicRecording).mockResolvedValue({
      mediaKey: SONG,
      title: 'Lonely',
      artists: [{ id: null, name: 'Someone', joinPhrase: '' }],
      durationMs: 1000,
      album: null,
    } as never)
    await expect(
      releaseSearchPlan(kinds().deps, { mediaKey: SONG, target: 'music', seasonNumber: null }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
  })

  it('places a film or series in the catalog before asking its plan, with the season wanted', async () => {
    const { deps, planned, placed } = kinds()
    await releaseSearchPlan(deps, { mediaKey: 'tmdb:tv:1399', seasonNumber: 2 })
    expect(placed).toEqual(['tmdb:tv:1399'])
    expect(planned).toEqual([
      { id: 'video', work: { mediaKey: 'tmdb:tv:1399', seasonNumber: 2 }, wanted: { bookFormat: 'ebook' } },
    ])
  })

  it('asks an album or a book through its own kind, in the format wanted', async () => {
    const { deps, planned, placed } = kinds()
    await releaseSearchPlan(deps, { mediaKey: ALBUM, target: 'music', seasonNumber: null })
    await releaseSearchPlan(deps, { mediaKey: 'airmeta:book:x', target: 'audiobook', seasonNumber: null })
    expect(planned.map(({ id, wanted }) => [id, wanted])).toEqual([
      ['music', { bookFormat: 'ebook' }],
      ['book', { bookFormat: 'audiobook' }],
    ])
    expect(placed).toEqual([])
  })
})
