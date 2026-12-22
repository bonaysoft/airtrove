import { episodeKey, movieKey, seriesKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { memoryMemberState } from '@server/test-support/memory-music'
import { describe, expect, it } from 'vitest'
import type { ShelfDeps as Deps } from './deps'
import { takeBackImportedMark } from './imported-marks'

const FIRST_SEEN = Date.parse('2026-12-01T00:00:00.000Z')
const MIDNIGHT = '2026-11-01T00:00:00.000Z'

async function setup() {
  const catalog = createMemoryLibraryCatalog()
  const memberState = memoryMemberState()
  const episodes = { ids: [] as string[] }
  const deps = {
    libraryCatalog: catalog,
    memberStateRepo: memberState.repo,
    playStateRepo: { ...memberState.playStates, listTitleItemIds: async () => episodes.ids },
    mediaKinds: testMediaKinds,
  } as unknown as Deps
  return { deps, catalog, memberState, episodes }
}

describe('taking back an imported mark', () => {
  it('takes back a midnight mark and one within fifteen minutes of first sight, keeping any other', async () => {
    const { deps, catalog, memberState } = await setup()
    const midnight = await catalog.put(movieKey(550), { title: 'Midnight' })
    const near = await catalog.put(movieKey(551), { title: 'Near' })
    const own = await catalog.put(movieKey(552), { title: 'Own' })
    memberState.mark('u', midnight, { favoritedAt: Date.parse(MIDNIGHT) })
    memberState.mark('u', near, { favoritedAt: FIRST_SEEN + 10 * 60 * 1000 })
    memberState.mark('u', own, { favoritedAt: FIRST_SEEN + 20 * 60 * 1000 })

    await expect(
      takeBackImportedMark(deps, 'u', { mediaKey: 'tmdb:movie:550', kind: 'movie' }, FIRST_SEEN),
    ).resolves.toEqual({ savedAt: MIDNIGHT, watchedAt: null })
    expect(memberState.marks.get('u')?.get(midnight)?.favoritedAt).toBeNull()

    await expect(
      takeBackImportedMark(deps, 'u', { mediaKey: 'tmdb:movie:551', kind: 'movie' }, FIRST_SEEN),
    ).resolves.toEqual({ savedAt: '2026-12-01T00:10:00.000Z', watchedAt: null })
    expect(memberState.marks.get('u')?.get(near)?.favoritedAt).toBeNull()

    await expect(
      takeBackImportedMark(deps, 'u', { mediaKey: 'tmdb:movie:552', kind: 'movie' }, FIRST_SEEN),
    ).resolves.toEqual({ savedAt: null, watchedAt: null })
    expect(memberState.marks.get('u')?.get(own)?.favoritedAt).toBe(FIRST_SEEN + 20 * 60 * 1000)
  })

  it('decides the saved mark and the played state on their own', async () => {
    const { deps, catalog, memberState } = await setup()
    const item = await catalog.put(movieKey(553), { title: 'Mixed' })
    memberState.mark('u', item, {
      favoritedAt: Date.parse(MIDNIGHT),
      playedAt: Date.parse('2026-12-05T18:00:00.000Z'),
    })
    await expect(
      takeBackImportedMark(deps, 'u', { mediaKey: 'tmdb:movie:553', kind: 'movie' }, FIRST_SEEN),
    ).resolves.toEqual({ savedAt: MIDNIGHT, watchedAt: null })
    expect(memberState.marks.get('u')?.get(item)?.favoritedAt).toBeNull()
    expect(memberState.marks.get('u')?.get(item)?.playedAt).toBe(Date.parse('2026-12-05T18:00:00.000Z'))
  })

  it('keeps a series episode the member played themselves while taking back the imported ones', async () => {
    const { deps, catalog, memberState, episodes } = await setup()
    const series = await catalog.put(seriesKey(100), { title: 'Show' })
    const first = await catalog.put(episodeKey(100, 1, 1), { title: 'Episode 1' })
    const second = await catalog.put(episodeKey(100, 1, 2), { title: 'Episode 2' })
    episodes.ids = [series, first, second]
    memberState.mark('u', series, { playedAt: Date.parse(MIDNIGHT) })
    memberState.mark('u', first, { playedAt: Date.parse(MIDNIGHT) })
    memberState.mark('u', second, { playedAt: Date.parse('2026-12-05T18:00:00.000Z') })

    await expect(takeBackImportedMark(deps, 'u', { mediaKey: 'tmdb:tv:100', kind: 'tv' }, FIRST_SEEN)).resolves.toEqual(
      { savedAt: null, watchedAt: MIDNIGHT },
    )
    expect(memberState.marks.get('u')?.get(series)?.playedAt).toBeNull()
    expect(memberState.marks.get('u')?.get(first)?.playedAt).toBeNull()
    expect(memberState.marks.get('u')?.get(second)?.playedAt).toBe(Date.parse('2026-12-05T18:00:00.000Z'))
  })
})
