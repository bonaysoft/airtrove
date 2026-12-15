import type { ComposedBookResponses } from '@server/modules/metadata'

export function bookWork(overrides: Partial<ComposedBookResponses['work']> = {}): ComposedBookResponses['work'] {
  return {
    requestedId: 'OL1W',
    airmetaId: 'ol-OL1W',
    work: 'OL1W',
    degraded: false,
    title: 'Dune',
    originalTitle: null,
    localizedTitle: null,
    authors: [{ airmetaId: 'ol-OL1A', id: 'OL1A', name: 'Frank Herbert' }],
    description: null,
    subjects: [],
    firstPublishYear: 1965,
    coverUrl: null,
    thumbnailUrl: null,
    isbns13: [],
    pages: null,
    publisher: null,
    series: null,
    translators: [],
    rating: null,
    editions: [],
    ...overrides,
  }
}
