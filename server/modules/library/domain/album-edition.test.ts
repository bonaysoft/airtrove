import { describe, expect, it } from 'vitest'
import { type AlbumTrackItem, alignAlbumTracks } from './album-edition'
import type { AlbumTrack } from './music-file'

const recording = (id: string) => `musicbrainz:recording:${id}`

function item(id: string, trackNumber: number | null, title: string, extra: Partial<AlbumTrackItem> = {}) {
  return { id, discNumber: 1, trackNumber, title, recordingKey: null, held: true, ...extra }
}

function track(trackNumber: number, title: string, recordingKey: string | null = null): AlbumTrack {
  return { discNumber: 1, trackNumber, title, recordingKey, durationMs: 200_000 }
}

describe('alignAlbumTracks', () => {
  it('moves an item to the track of its recording and keeps one already there', () => {
    const { items, missing } = alignAlbumTracks(
      [
        item('a', 1, 'Luvin', { recordingKey: recording('luvin') }),
        item('b', 2, 'Radio', { recordingKey: recording('radio') }),
      ],
      [
        track(1, 'Girl Gone Wild', recording('wild')),
        track(2, 'Radio', recording('radio')),
        track(3, 'Luvin', recording('luvin')),
      ],
    )
    expect(items.map(({ id, trackNumber, changed }) => [id, trackNumber, changed])).toEqual([
      ['a', 3, true],
      ['b', 2, false],
    ])
    expect(missing.map((listed) => listed.title)).toEqual(['Girl Gone Wild'])
  })

  it('places an item by its title when its recording is not listed, a held item before an empty one', () => {
    const { items } = alignAlbumTracks(
      [
        item('empty', 2, 'Falling Free', { held: false, recordingKey: recording('old') }),
        item('file', null, 'Falling Free', { recordingKey: recording('other') }),
      ],
      [track(5, 'Falling Free', recording('new'))],
    )
    expect(items.map(({ id, trackNumber, changed }) => [id, trackNumber, changed])).toEqual([
      ['empty', null, true],
      ['file', 5, true],
    ])
  })

  it('leaves the list with an item the edition has no track for, a remix included', () => {
    const { items } = alignAlbumTracks(
      [item('remix', 8, 'Masterpiece (Kid Capri’s remix)'), item('bonus', null, 'B‐Day Song')],
      [track(11, 'Masterpiece')],
    )
    expect(items.map(({ id, discNumber, trackNumber, changed }) => [id, discNumber, trackNumber, changed])).toEqual([
      ['remix', 1, null, true],
      ['bonus', 1, null, false],
    ])
  })

  it('takes the listed title and duration for a moved item', () => {
    const [moved] = alignAlbumTracks(
      [item('a', 4, 'Im a Sinner', { recordingKey: recording('sinner') })],
      [track(9, 'I’m a Sinner', recording('sinner'))],
    ).items
    expect(moved).toMatchObject({ trackNumber: 9, title: 'I’m a Sinner', durationMs: 200_000, changed: true })
  })
})
