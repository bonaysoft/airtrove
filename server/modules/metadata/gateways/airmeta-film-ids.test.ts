import { MetadataBusyError, ResourceUpstreamError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import type { MetadataRead, MetadataReadOptions, MetadataReadResult } from '../ports'
import { createAirMetaFilmIds } from './airmeta-film-ids'

describe('createAirMetaFilmIds', () => {
  it('reads Douban and Letterboxd films through one batch, telling a miss from a film still being matched', async () => {
    const batch = vi.fn(
      async (reads: MetadataRead[]): Promise<MetadataReadResult[]> =>
        reads.map((read) =>
          read.path === 'douban/film/1292052'
            ? { status: 200, body: { tmdb: { kind: 'movie', id: 278 } } }
            : read.path === 'letterboxd/film/no-such-film'
              ? { status: 200, body: { tmdb: null } }
              : { status: 503, body: null, retryAfterSeconds: 30 },
        ),
    )
    const answers = await createAirMetaFilmIds({ batch }).match([
      { source: 'douban', id: '1292052' },
      { source: 'letterboxd', id: 'no-such-film' },
      { source: 'letterboxd', id: 'parasite-2019' },
    ])

    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0]?.[0]).toEqual([
      { provider: 'ids', path: 'douban/film/1292052' },
      { provider: 'ids', path: 'letterboxd/film/no-such-film' },
      { provider: 'ids', path: 'letterboxd/film/parasite-2019' },
    ])
    expect(answers).toEqual([{ kind: 'movie', tmdbId: 278 }, null, undefined])
  })

  it('counts a film AirMeta answers as pending as still being matched [spec: imports/pending-matches]', async () => {
    const batch = vi.fn(
      async (): Promise<MetadataReadResult[]> => [{ status: 202, body: { state: 'pending' }, retryAfterSeconds: 30 }],
    )
    const answers = await createAirMetaFilmIds({ batch }).match([{ source: 'douban', id: '3011091' }])
    expect(answers).toEqual([undefined])
  })

  it('counts a pending item in a batch as still being matched and keeps the films it matched [spec: imports/pending-matches]', async () => {
    const batch = vi.fn(
      async (): Promise<MetadataReadResult[]> => [
        { status: 200, body: { tmdb: { kind: 'movie', id: 278 } } },
        { status: 202, body: { state: 'pending' }, retryAfterSeconds: 30 },
      ],
    )
    const answers = await createAirMetaFilmIds({ batch }).match([
      { source: 'douban', id: '1292052' },
      { source: 'douban', id: '3011091' },
    ])
    expect(answers).toEqual([{ kind: 'movie', tmdbId: 278 }, undefined])
  })

  it('stops as busy when AirMeta has spent its budget', async () => {
    const batch = vi.fn(
      async (reads: MetadataRead[]): Promise<MetadataReadResult[]> =>
        reads.map((_, index) =>
          index === 0 ? { status: 200, body: { tmdb: null } } : { status: 429, body: null, retryAfterSeconds: 45 },
        ),
    )
    await expect(
      createAirMetaFilmIds({ batch }).match([
        { source: 'douban', id: '1' },
        { source: 'douban', id: '2' },
      ]),
    ).rejects.toEqual(new MetadataBusyError(45))
  })

  it('fails the read when AirMeta did not answer a batch, rather than counting its films as pending', async () => {
    const batch = vi.fn(
      async (reads: MetadataRead[]): Promise<MetadataReadResult[]> =>
        reads.map(() => ({ status: 502, body: null, unanswered: true })),
    )
    await expect(createAirMetaFilmIds({ batch }).match([{ source: 'douban', id: '1' }])).rejects.toEqual(
      new ResourceUpstreamError('AirMeta could not be reached to match films (502).'),
    )
  })

  it('counts the films of a reply AirMeta left unanswered as still being matched when it answered others [spec: imports/match-answered-in-part]', async () => {
    const batch = vi.fn(
      async (reads: MetadataRead[]): Promise<MetadataReadResult[]> =>
        reads.map((read) =>
          read.path === 'douban/film/1292052'
            ? { status: 200, body: { tmdb: { kind: 'movie', id: 278 } } }
            : { status: 502, body: null, unanswered: true },
        ),
    )
    const answers = await createAirMetaFilmIds({ batch }).match([
      { source: 'douban', id: '1292052' },
      { source: 'douban', id: '1291546' },
    ])
    expect(answers).toEqual([{ kind: 'movie', tmdbId: 278 }, undefined])
  })

  it('gives AirMeta half a minute to match, longer than a page waits for metadata', async () => {
    const batch = vi.fn(
      async (_reads: MetadataRead[], _options?: MetadataReadOptions): Promise<MetadataReadResult[]> => [
        { status: 200, body: { tmdb: null } },
      ],
    )
    await createAirMetaFilmIds({ batch }).match([{ source: 'douban', id: '1' }])
    expect(batch.mock.calls[0]?.[1]).toMatchObject({ timeoutMs: 30_000 })
  })

  it('fails the read when AirMeta answers an id with an error other than still matching', async () => {
    const batch = vi.fn(
      async (reads: MetadataRead[]): Promise<MetadataReadResult[]> =>
        reads.map((_, index) => (index === 0 ? { status: 503, body: null } : { status: 500, body: null })),
    )
    await expect(
      createAirMetaFilmIds({ batch }).match([
        { source: 'douban', id: '1' },
        { source: 'douban', id: '2' },
      ]),
    ).rejects.toEqual(new ResourceUpstreamError('AirMeta could not match a film (500).'))
  })

  it('reads nothing for no films', async () => {
    const batch = vi.fn()
    expect(await createAirMetaFilmIds({ batch }).match([])).toEqual([])
    expect(batch).not.toHaveBeenCalled()
  })
})
