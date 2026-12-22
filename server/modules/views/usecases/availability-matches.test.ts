import { movieKey, PROVIDERS } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { createMemorySubscriptionsRepo, subscriptionRecord } from '@server/modules/subscriptions/testing'
import { describe, expect, it } from 'vitest'
import { getTitleAvailability } from './availability'
import { getTitleAvailabilityWithMatches } from './availability-matches'
import type { Deps } from './deps'

const links = {
  mediaFileStream: (id: string) => `/files/${id}`,
  downloadFiles: (id: string) => `/downloads/${id}/files`,
  downloadFileStream: (id: string, fileIdx: number) => `/downloads/${id}/files/${fileIdx}`,
}
const member = { userId: 'member', isAdmin: false }
const other = { userId: 'other', isAdmin: false }

function fakeDeps() {
  const libraryCatalog = createMemoryLibraryCatalog()
  const subscriptionsRepo = createMemorySubscriptionsRepo()
  const deps = {
    streamBuffer: {},
    mediaFilesRepo: { listByTitles: async () => [], countSeriesEpisodes: async () => [] },
    downloadsRepo: { listForMedia: async () => [] },
    requestsRepo: { listForItems: async () => [], listByDownloads: async () => [] },
    storagesRepo: { listEnabled: async () => [] },
    libraryCatalog,
    subscriptionsRepo,
  } as unknown as Deps
  return { deps, libraryCatalog, subscriptionsRepo }
}

describe('title availability with film matches', () => {
  it('adds filmMatches only where the viewer may correct them, leaving the rest of the answer as availability has it', async () => {
    const { deps, libraryCatalog, subscriptionsRepo } = fakeDeps()
    const item = await libraryCatalog.put(movieKey(550), { title: 'Fight Club' })
    await libraryCatalog.addExternalIds(item, [{ provider: PROVIDERS.doubanFilm, externalId: '1292052' }])
    subscriptionsRepo.rows.push(
      subscriptionRecord({ id: 'sub-1', userId: 'member', source: 'account', sourceKey: 'douban', action: 'mark' }),
    )
    await subscriptionsRepo.recordItems('sub-1', [{ itemId: item, state: 'seen' }], 1)
    const keys = ['tmdb:movie:550', 'tmdb:movie:13']

    const plain = await getTitleAvailability(deps, member, keys, links)
    const withMatches = await getTitleAvailabilityWithMatches(deps, member, keys, links)
    expect(withMatches[0]?.filmMatches).toEqual([{ source: 'douban', sourceId: '1292052' }])
    expect(withMatches[0]).toEqual({ ...plain[0], filmMatches: [{ source: 'douban', sourceId: '1292052' }] })
    expect(withMatches[1]).toEqual(plain[1])
    expect(withMatches[1]).not.toHaveProperty('filmMatches')

    const otherPlain = await getTitleAvailability(deps, other, keys, links)
    const otherWithMatches = await getTitleAvailabilityWithMatches(deps, other, keys, links)
    expect(otherWithMatches).toEqual(otherPlain)
    expect(otherWithMatches[0]).not.toHaveProperty('filmMatches')
  })
})
