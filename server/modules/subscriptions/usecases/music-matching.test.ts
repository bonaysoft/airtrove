import { MetadataBusyError } from '@server/kernel/errors'
import type { SongRecord } from '@server/modules/library'
import { MusicProviderError } from '@server/modules/metadata'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { matchMusicTracks } from './music-matching'

type MusicIds = NonNullable<Deps['musicIds']>
type MusicIdQuery = Parameters<MusicIds['match']>[0][number]
type MusicIdMatch = NonNullable<Awaited<ReturnType<MusicIds['match']>>[number]>

const NOW = new Date('2026-12-04T00:00:00.000Z')

function song(id: string, title: string): SongRecord {
  return {
    id,
    provider: 'netease',
    externalId: id,
    mediaKey: `netease:track:${id}`,
    title,
    artists: ['周深'],
    album: null,
    coverUrl: null,
    durationMs: 383_000,
    held: false,
    identity: { status: 'pending', songKey: null, albumKey: null },
  }
}

type Answer = MusicIdMatch | null | undefined

function identified(song: string, album: string): MusicIdMatch {
  return { airmeta: { song, album, artist: 'am-artist' }, title: null, artist: null }
}

type ProviderMatch = Awaited<ReturnType<Deps['musicProvider']['match']>>

function fixture(
  tracks: SongRecord[],
  answer: (query: MusicIdQuery) => Answer | Promise<never>,
  provider: (title: string) => ProviderMatch | Promise<never> = () => null,
  match: (queries: MusicIdQuery[]) => Promise<Answer[]> = (queries) =>
    Promise.all(queries.map(async (query) => answer(query))),
) {
  const listToMatch = vi.fn(async () => tracks)
  const setMatch = vi.fn(async () => undefined)
  const resumeFiling = vi.fn(async () => undefined)
  const providerMatch = vi.fn(async (input: { title: string }) => provider(input.title))
  const matchMock = vi.fn(match)
  const deps = {
    songsRepo: { setMatch },
    listedSongsRepo: { listToMatch },
    musicIds: { match: matchMock },
    downloadUploadsRepo: { resumeFiling },
    musicProvider: { match: providerMatch },
  } as unknown as Deps
  return { deps, listToMatch, setMatch, match: matchMock, providerMatch, resumeFiling }
}

const checked = (songKey: string | null, albumKey: string | null) => [
  { songKey, albumKey, checkedAt: NOW.getTime() },
  NOW.getTime(),
]

describe('matchMusicTracks [spec: music/playlists/songs-identified, music/playlists/airmeta-match]', () => {
  it('ties each song to the AirMeta song and album AirMeta answers, whether or not MusicBrainz holds it', async () => {
    const f = fixture([song('1434062381', '达拉崩吧 (Live)'), song('2', 'Paranoid Android')], (query) =>
      query.id === '1434062381'
        ? identified('am-01a27b53-b461-7caa-a89c-92572d2c3d23', 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4')
        : identified('mb-rec-1', 'mb-rg-1'),
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 2, notFound: 0 })

    expect(f.listToMatch).toHaveBeenCalledWith(Date.parse('2026-11-27T00:00:00.000Z'), 50)
    expect(f.match).toHaveBeenCalledOnce()
    expect(f.match).toHaveBeenCalledWith([
      { source: 'netease', type: 'track', id: '1434062381', title: '达拉崩吧 (Live)', artist: '周深' },
      { source: 'netease', type: 'track', id: '2', title: 'Paranoid Android', artist: '周深' },
    ])
    expect(f.setMatch).toHaveBeenNthCalledWith(
      1,
      '1434062381',
      ...checked(
        'airmeta:song:am-01a27b53-b461-7caa-a89c-92572d2c3d23',
        'airmeta:album:am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
      ),
    )
    expect(f.setMatch).toHaveBeenNthCalledWith(2, '2', ...checked('airmeta:song:mb-rec-1', 'airmeta:album:mb-rg-1'))
    expect(f.resumeFiling).toHaveBeenCalledWith(['netease:track:1434062381', 'netease:track:2'])
  })

  it('keeps a live, instrumental or remixed version its own song, as AirMeta answers it, never merged by name', async () => {
    const f = fixture([song('10', '起风了'), song('11', '起风了 (Live)'), song('12', '起风了 (Remix)')], (query) =>
      identified(`am-song-${query.id}`, 'am-album'),
    )

    await matchMusicTracks(f.deps, NOW)

    const songKeys = f.setMatch.mock.calls.map((call) => (call as unknown[])[1] as { songKey: string })
    expect(songKeys.map(({ songKey }) => songKey)).toEqual([
      'airmeta:song:am-song-10',
      'airmeta:song:am-song-11',
      'airmeta:song:am-song-12',
    ])
  })

  it('leaves a song AirMeta cannot answer yet unidentified, so the next run asks again', async () => {
    const f = fixture([song('1', '东风破'), song('2', '海阔天空')], (query) =>
      query.id === '1' ? undefined : identified('am-2', 'am-album-2'),
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 1, notFound: 0 })
    expect(f.setMatch).toHaveBeenCalledOnce()
    expect(f.setMatch).toHaveBeenCalledWith('2', ...checked('airmeta:song:am-2', 'airmeta:album:am-album-2'))
  })

  it('records a song AirMeta knows no song for as not identified, and asks again after a week', async () => {
    const f = fixture([song('1', 'Unknown Demo'), song('2', 'No album')], (query) =>
      query.id === '1' ? null : { airmeta: { song: 'am-2', album: null, artist: null }, title: null, artist: null },
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 0, notFound: 2 })
    expect(f.listToMatch).toHaveBeenCalledWith(NOW.getTime() - 7 * 24 * 60 * 60 * 1000, 50)
    expect(f.setMatch).toHaveBeenNthCalledWith(1, '1', ...checked(null, null))
    expect(f.setMatch).toHaveBeenNthCalledWith(2, '2', ...checked(null, null))
  })

  it('leaves every song unidentified when AirMeta fails to answer the batch', async () => {
    const f = fixture([song('1', 'Paranoid Android')], () => Promise.reject(new Error('network')))

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 0, notFound: 0 })
    expect(f.setMatch).not.toHaveBeenCalled()
  })

  it('stops the run when AirMeta says it is busy, so the cooldown decides when to ask again', async () => {
    const f = fixture([song('1', 'Paranoid Android'), song('2', 'Airbag')], () =>
      Promise.reject(new MetadataBusyError(60)),
    )

    await expect(matchMusicTracks(f.deps, NOW)).rejects.toBeInstanceOf(MetadataBusyError)
    expect(f.match).toHaveBeenCalledOnce()
    expect(f.setMatch).not.toHaveBeenCalled()
  })

  it('records every song AirMeta answered before a batch slower than its read timeout was dropped [spec: music/playlists/songs-identified]', async () => {
    const tracks = Array.from({ length: 12 }, (_, index) => song(String(index), `Song ${index}`))
    const f = fixture(
      tracks,
      () => undefined,
      () => null,
      (queries) =>
        queries.length === tracks.length
          ? Promise.resolve(queries.map(() => undefined))
          : Promise.resolve(queries.map(() => identified('am-song', 'am-album'))),
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 12, notFound: 0 })
    expect(f.match.mock.calls.length).toBeGreaterThan(1)
    expect(f.match.mock.calls.flatMap(([queries]) => queries as MusicIdQuery[])).toHaveLength(12)
    expect(f.setMatch).toHaveBeenCalledTimes(12)
  })

  it('keeps the songs one chunk answered when a later chunk is dropped, leaving them due again', async () => {
    const tracks = Array.from({ length: 12 }, (_, index) => song(String(index), `Song ${index}`))
    let calls = 0
    const f = fixture(
      tracks,
      () => undefined,
      () => null,
      (queries) => {
        calls += 1
        return Promise.resolve(
          calls === 2 ? queries.map(() => undefined) : queries.map(() => identified('am-song', 'am-album')),
        )
      },
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 10, notFound: 0 })
    expect(f.setMatch).toHaveBeenCalledTimes(10)
  })

  it('asks AirMeta by title for a song from a service it does not catalog', async () => {
    const local = { ...song('l1', 'Airbag'), provider: 'navidrome', album: { title: 'OK Computer' } } as SongRecord
    const unknown = { ...song('l2', 'Unknown Demo'), provider: 'navidrome' }
    const f = fixture(
      [local, unknown],
      () => undefined,
      (title) => (title === 'Airbag' ? { song: 'mb-rec-a', album: 'mb-rg-a' } : null),
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 1, notFound: 1 })
    expect(f.match).toHaveBeenCalledWith([])
    expect(f.providerMatch).toHaveBeenCalledWith({
      title: 'Airbag',
      artist: '周深',
      album: 'OK Computer',
      durationMs: 383_000,
    })
    expect(f.setMatch).toHaveBeenNthCalledWith(1, 'l1', ...checked('airmeta:song:mb-rec-a', 'airmeta:album:mb-rg-a'))
    expect(f.setMatch).toHaveBeenNthCalledWith(2, 'l2', ...checked(null, null))
  })

  it('stops asking by title once AirMeta cannot answer, leaving the rest for the next run', async () => {
    const tracks = [song('l1', 'Airbag'), song('l2', 'Let Down')].map((track) => ({ ...track, provider: 'navidrome' }))
    const f = fixture(
      tracks,
      () => undefined,
      () => Promise.reject(new MusicProviderError('unavailable', 502, 'upstream')),
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 0, notFound: 0 })
    expect(f.providerMatch).toHaveBeenCalledOnce()
    expect(f.setMatch).not.toHaveBeenCalled()
  })

  it('does nothing when no song waits to be identified', async () => {
    const f = fixture([], () => undefined)

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 0, notFound: 0 })
    expect(f.match).not.toHaveBeenCalled()
  })
})
