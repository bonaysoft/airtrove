import { describe, expect, it } from 'vitest'
import {
  type AlbumTrack,
  audioFormat,
  isAudioFile,
  placeAudioFile,
  readAudioResolution,
  readTrackPosition,
  readTrackTitle,
} from './music-file'

const okComputer: AlbumTrack[] = [
  { discNumber: 1, trackNumber: 1, title: 'Airbag', songKey: 'airmeta:song:mb-a', durationMs: 284000 },
  {
    discNumber: 1,
    trackNumber: 2,
    title: 'Paranoid Android',
    songKey: 'airmeta:song:mb-b',
    durationMs: 383000,
  },
  {
    discNumber: 1,
    trackNumber: 3,
    title: 'Subterranean Homesick Alien',
    songKey: 'airmeta:song:mb-c',
    durationMs: 267000,
  },
]
const twoDiscs: AlbumTrack[] = [
  { discNumber: 1, trackNumber: 1, title: 'One', songKey: null, durationMs: null },
  { discNumber: 2, trackNumber: 1, title: 'Uno', songKey: null, durationMs: null },
]

describe('readTrackPosition', () => {
  it.each([
    ['02 - Paranoid Android.flac', { discNumber: null, trackNumber: 2 }],
    ['02. Paranoid Android.flac', { discNumber: null, trackNumber: 2 }],
    ['Track 07.mp3', { discNumber: null, trackNumber: 7 }],
    ['1-03 Subterranean.flac', { discNumber: 1, trackNumber: 3 }],
    ['CD2/04 Song.flac', { discNumber: 2, trackNumber: 4 }],
    ['Disc 1/04 Song.flac', { discNumber: 1, trackNumber: 4 }],
    ['Radiohead - 05 - Let Down.mp3', { discNumber: null, trackNumber: 5 }],
  ])('%s', (path, expected) => {
    expect(readTrackPosition(path)).toEqual(expected)
  })

  it('finds no number in a bare title', () => {
    expect(readTrackPosition('Airbag.flac')).toBeNull()
  })
})

describe('readTrackTitle', () => {
  it.each([
    ['02 - Paranoid Android.flac', 'Paranoid Android'],
    ['Music/Radiohead/OK Computer/01. Airbag.flac', 'Airbag'],
    ['1-03 Subterranean_Homesick_Alien.flac', 'Subterranean Homesick Alien'],
    ['Radiohead - 05 - Let Down.mp3', 'Let Down'],
    ['Airbag.flac', 'Airbag'],
  ])('%s', (path, expected) => {
    expect(readTrackTitle(path)).toBe(expected)
  })
})

describe('placeAudioFile [spec: music/get/filing/album-filed]', () => {
  it('places a track by its title in either Chinese writing before considering the number', () => {
    const track = { ...okComputer[0]!, title: '心太軟' }
    expect(placeAudioFile('02 - 心太软.flac', [track, okComputer[1]!])).toMatchObject(track)
  })

  it('uses track credits and catalog spellings while keeping unrelated recordings separate [spec: music/get/filing/track-credits]', () => {
    const track = { ...okComputer[0]!, title: '刀馬旦', artists: ['李玟'], names: ['Dao Ma Dan'] }
    expect(placeAudioFile('01-01 李玟, 周杰伦 - 刀马旦.flac', [track])).toMatchObject(track)
    expect(placeAudioFile('01 Dao Ma Dan.flac', [track])).toMatchObject(track)
    for (const name of [
      '01-02 李玟, 周杰伦 - 刀马旦.flac',
      '01-01 Other, 李玟 - 刀马旦.flac',
      '01 刀马旦 (Remix).flac',
    ])
      expect(placeAudioFile(name, [track])).toBeNull()
  })

  it('matches a file to its track by title, whatever its number', () => {
    expect(placeAudioFile('Music/Radiohead/OK Computer (1997)/09 - Paranoid Android.flac', okComputer)).toEqual({
      discNumber: 1,
      trackNumber: 2,
      title: 'Paranoid Android',
      songKey: 'airmeta:song:mb-b',
      durationMs: 383000,
      format: 'flac',
    })
  })

  it('requires a matching name and version [spec: music/get/filing/track-by-number-only]', () => {
    expect(placeAudioFile('03 - Subterranean Homesick Alien (Remastered).mp3', okComputer)?.songKey).toBe(
      'airmeta:song:mb-c',
    )
    for (const name of [
      '01 track one.flac',
      'CD2/01 Something.flac',
      '12 - Hidden Track.ogg',
      '01.flac',
      'Track 03.mp3',
      'Airbag (Karaoke Version).flac',
      'Airbag [Live].flac',
      'Paranoid.flac',
    ]) {
      expect(placeAudioFile(name, okComputer)).toBeNull()
    }
    expect(placeAudioFile('Bonus.wav', [])).toBeNull()
    expect(
      placeAudioFile('01 - Airbag (Karaoke Version).flac', [{ ...okComputer[0]!, title: 'Airbag (Karaoke Version)' }])
        ?.trackNumber,
    ).toBe(1)
  })

  it('accepts a credited translation only for the linked recording, without overriding a different track title', () => {
    const recording = { key: okComputer[1]!.songKey!, title: '偏执的安卓' }
    expect(placeAudioFile('07 偏執的安卓.flac', okComputer, { recording })?.title).toBe('Paranoid Android')
    expect(placeAudioFile('01 Airbag.flac', okComputer, { recording: { ...recording, title: 'Airbag' } })).toBeNull()
    expect(
      placeAudioFile('02 Paranoid Android.flac', okComputer, { recording: { ...recording, key: 'missing' } }),
    ).toBeNull()
  })

  it('disambiguates repeated titles by disc and number and only accepts bare numbers with explicit confirmation', () => {
    const tracks = twoDiscs.map((track) => ({ ...track, title: 'One' }))
    expect(placeAudioFile('01 - One.flac', tracks)).toBeNull()
    expect(placeAudioFile('CD 2/01 - One.flac', tracks)?.discNumber).toBe(2)
    expect(placeAudioFile('CD 2/01.flac', tracks, { allowNumber: true })?.discNumber).toBe(2)
    expect(placeAudioFile('Track 03.mp3', okComputer, { allowNumber: true })?.title).toBe('Subterranean Homesick Alien')
    expect(placeAudioFile('01 - 22.mp3', [{ ...tracks[0]!, title: '22' }])?.title).toBe('22')
  })
})

describe('audio files', () => {
  it('knows audio by extension or content type', () => {
    expect(isAudioFile('a.FLAC', null)).toBe(true)
    expect(isAudioFile('a.bin', 'audio/mpeg')).toBe(true)
    expect(isAudioFile('cover.jpg', 'image/jpeg')).toBe(false)
    expect(audioFormat('song.M4A')).toBe('m4a')
    expect(audioFormat('noext')).toBe('audio')
  })
})

describe('readAudioResolution', () => {
  it.each([
    ['Radiohead - OK Computer (1997) [FLAC 24bit-96kHz]', 24, 96000],
    ['Radiohead - OK Computer [16-44.1]', 16, 44100],
    ['OK Computer (2016 Remaster) 24 Bit / 192 kHz', 24, 192000],
    ['OK Computer [24-Bit 88.2kHz]', 24, 88200],
    ['OK Computer WEB FLAC 24bit', 24, null],
    ['OK Computer 48kHz', null, 48000],
    ['OK_Computer_16_bit_44.1_kHz', 16, 44100],
  ])('reads %s', (title, bitDepth, sampleRateHz) => {
    expect(readAudioResolution('flac', title)).toEqual({ bitDepth, sampleRateHz })
  })

  it('falls back to the folders and names nothing it cannot read', () => {
    expect(readAudioResolution('flac', null, 'Music/A/B [24-96]/01 x.flac')).toEqual({
      bitDepth: 24,
      sampleRateHz: 96000,
    })
    expect(
      readAudioResolution('flac', 'Radiohead - OK Computer (1997)', 'Music/Radiohead/OK Computer (1997)/02.flac'),
    ).toEqual({
      bitDepth: null,
      sampleRateHz: null,
    })
    expect(readAudioResolution('flac', 'Album 2016-48 Tour')).toEqual({ bitDepth: null, sampleRateHz: null })
    expect(readAudioResolution('mp3', 'Album [24-96]')).toEqual({ bitDepth: null, sampleRateHz: null })
  })
})
