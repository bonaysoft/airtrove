import { describe, expect, it } from 'vitest'
import { isLyricsFile, lyricsStem, sidecarLyricsKey } from './lyrics'

describe('sidecar lyrics beside a song [spec: music/lyrics/file-first]', () => {
  it('names the .lrc beside a file and the stem both share', () => {
    expect(sidecarLyricsKey('Music/A.b/Song.flac')).toBe('Music/A.b/Song.lrc')
    expect(sidecarLyricsKey('Music/A.b/Song')).toBeNull()
    expect(sidecarLyricsKey('Music/.hidden')).toBeNull()
    expect(lyricsStem('Music/A.b/Song.FLAC')).toBe('music/a.b/song')
    expect(lyricsStem('Music/A.b/Song.LRC')).toBe('music/a.b/song')
    expect(lyricsStem('Music/A.b/Song')).toBe('music/a.b/song')
    expect(isLyricsFile('a/Song.LRC')).toBe(true)
    expect(isLyricsFile('a/Song.flac')).toBe(false)
  })
})
