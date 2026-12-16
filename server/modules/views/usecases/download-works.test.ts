import type { DownloadWorkSource } from '@server/modules/acquisition'
import { memoryItemCards } from '@server/test-support/item-cards'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { downloadWorks } from './download-works'

function source(overrides: Partial<DownloadWorkSource> & Pick<DownloadWorkSource, 'id' | 'resourceKey'>) {
  return { name: '', label: null, request: null, ...overrides }
}

function deps(): Deps {
  return {
    itemCards: memoryItemCards([
      { kind: 'movie', id: 872585, title: '奥本海默', releaseYear: '2023', posterUrl: 'https://image.test/872585.jpg' },
      { kind: 'tv', id: 95396, title: '人生切割术', releaseYear: '2022', posterUrl: 'https://image.test/95396.jpg' },
    ]),
    libraryCatalog: {
      itemIdsOf: vi.fn(async () => new Map()),
      views: vi.fn(async () => new Map()),
    },
  } as never as Deps
}

describe('downloadWorks', () => {
  it('names and pictures a download with no request by the title it was started for, as Stremio starts them [spec: downloads/tasks/started-from-stremio-shows-title]', async () => {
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
})
