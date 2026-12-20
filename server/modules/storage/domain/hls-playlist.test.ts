import { describe, expect, it } from 'vitest'
import { playlistEntry, rewritePlaylist } from './hls-playlist'

const base = 'https://video.pds.quark.cn/film/index.m3u8'
const playlist = [
  '#EXTM3U',
  '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key-id",KEYFORMAT="com.apple.streamingkeydelivery"',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="iframes.m3u8"',
  '#EXTINF:6.0,',
  'http://video.pds.quark.cn/film/seg-0.ts',
  '',
  '#EXTINF:6.0,',
  '../seg-1.ts',
].join('\r\n')

describe('[spec: cloud-drives/quark-hls-playback] an HLS playlist', () => {
  it('numbers every URI in order and keeps its other lines', () => {
    expect(rewritePlaylist(playlist, base, (index) => `/part/${index}`)).toBe(
      [
        '#EXTM3U',
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="/part/0",KEYFORMAT="com.apple.streamingkeydelivery"',
        '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="/part/1"',
        '#EXTINF:6.0,',
        '/part/2',
        '',
        '#EXTINF:6.0,',
        '/part/3',
      ].join('\n'),
    )
  })

  it('resolves an entry against the playlist, and refuses one that is not HTTPS', () => {
    expect(playlistEntry(playlist, base, 0)).toEqual({ url: null, playlist: false })
    expect(playlistEntry(playlist, base, 1)).toEqual({
      url: 'https://video.pds.quark.cn/film/iframes.m3u8',
      playlist: true,
    })
    expect(playlistEntry(playlist, base, 2)).toEqual({ url: null, playlist: false })
    expect(playlistEntry(playlist, base, 3)).toEqual({ url: 'https://video.pds.quark.cn/seg-1.ts', playlist: false })
    expect(playlistEntry(playlist, base, 4)).toBeNull()
  })
})
