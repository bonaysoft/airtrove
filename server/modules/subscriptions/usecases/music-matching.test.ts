import { MetadataBusyError } from '@server/kernel/errors'
import type { SongRecord } from '@server/modules/library'
import { MusicProviderError } from '@server/modules/metadata'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { matchMusicTracks } from './music-matching'

const NOW = new Date('2026-12-04T00:00:00.000Z')

function song(id: string, title: string): SongRecord {
  return {
    id,
    provider: 'netease',
    externalId: id,
    mediaKey: `netease:track:${id}`,
    title,
    artists: ['Radiohead'],
    album: null,
    coverUrl: null,
    durationMs: 383_000,
    held: false,
    musicbrainz: { status: 'pending', recordingKey: null, albumKey: null },
  }
}

function fixture(
  tracks: SongRecord[],
  search: (title: string) => Promise<{ recording: string; releaseGroup: string } | null>,
) {
  const listTracksToMatch = vi.fn(async () => tracks)
  const setMusicBrainzMatch = vi.fn(async () => undefined)
  const match = vi.fn(async (input: { title: string }) => search(input.title))
  const deps = {
    songsRepo: { setMatch: setMusicBrainzMatch },
    listedSongsRepo: { listToMatch: listTracksToMatch },
    musicProvider: { match },
  } as unknown as Deps
  return { deps, listTracksToMatch, setMusicBrainzMatch, match }
}

describe('matchMusicTracks [spec: music/playlists/songs-matched, music/playlists/airmeta-match]', () => {
  it('ties a known song to its recording and album, marks an unknown one, and looks unknown ones up again after a week', async () => {
    const f = fixture([song('1', 'Paranoid Android'), song('2', 'Unknown Demo')], async (title) =>
      title === 'Paranoid Android' ? { recording: 'rec-1', releaseGroup: 'rg-1' } : null,
    )

    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 1, notFound: 1 })

    expect(f.listTracksToMatch).toHaveBeenCalledWith(Date.parse('2026-11-27T00:00:00.000Z'), 50)
    expect(f.match).toHaveBeenCalledWith({
      title: 'Paranoid Android',
      artist: 'Radiohead',
      album: null,
      durationMs: 383_000,
    })
    expect(f.setMusicBrainzMatch).toHaveBeenNthCalledWith(
      1,
      '1',
      {
        recordingKey: 'musicbrainz:recording:rec-1',
        albumKey: 'musicbrainz:release-group:rg-1',
        checkedAt: NOW.getTime(),
      },
      NOW.getTime(),
    )
    expect(f.setMusicBrainzMatch).toHaveBeenNthCalledWith(
      2,
      '2',
      {
        recordingKey: null,
        albumKey: null,
        checkedAt: NOW.getTime(),
      },
      NOW.getTime(),
    )
  })

  it('asks MusicBrainz once per song and leaves the rest for the next run when it cannot answer', async () => {
    const f = fixture([song('1', 'Paranoid Android'), song('2', 'Airbag')], async () => {
      throw new MusicProviderError('busy', 503, 'MUSICBRAINZ_REQUEST_FAILED')
    })
    expect(await matchMusicTracks(f.deps, NOW)).toEqual({ matched: 0, notFound: 0 })
    expect(f.match).toHaveBeenCalledOnce()
    expect(f.setMusicBrainzMatch).not.toHaveBeenCalled()
  })

  it('stops the run when AirMeta says it is busy, so the cooldown decides when to ask again', async () => {
    const f = fixture([song('1', 'Paranoid Android'), song('2', 'Airbag')], async () => {
      throw new MetadataBusyError(60)
    })
    await expect(matchMusicTracks(f.deps, NOW)).rejects.toBeInstanceOf(MetadataBusyError)
    expect(f.match).toHaveBeenCalledOnce()
    expect(f.setMusicBrainzMatch).not.toHaveBeenCalled()
  })
})
