import type { MusicAlbumSearchItem } from '@shared/types/metadata'
import { describe, expect, it } from 'vitest'
import { rankScanAlbums } from './named-scan-candidates'

const album = (mbid: string, title: string, artist: string) =>
  ({
    mediaKey: `musicbrainz:release-group:${mbid}`,
    releaseGroupMbid: mbid,
    title,
    names: [{ value: title, primary: true }],
    artist,
    artists: [{ id: artist, name: artist }],
    releaseYear: null,
  }) as unknown as MusicAlbumSearchItem

const guess = (title: string, creator: string | null) => ({
  title,
  creator,
  year: null,
  seasonNumber: null,
  episodeNumber: null,
})

function filed(title: string, creator: string | null, results: MusicAlbumSearchItem[]) {
  const best = rankScanAlbums(guess(title, creator), results).find((candidate) => candidate.best)
  return best?.kind === 'album' ? best.album.title : null
}

describe('a folder that writes the album title differently [spec: library/scan-album-folder-title-variants]', () => {
  it.each([
    ['知足 最真杰作选', '五月天', '知足', ['神的孩子都在跳舞', '後青春期的詩']],
    ['SHIN 同名专辑', '信乐团', 'Shin', ['挑信', '海闊天空']],
    ['男人的好 新歌+精选', '张宇', '男人的好', ['月亮、太陽', '雨一直下']],
    ['蔡旻佑首张创作专辑 19', '蔡旻佑', '19', ['搜尋蔡旻佑', '寂寞，好了']],
    ['3面夏娃', '萧亚轩', '三面夏娃: 真摯的夏娃', ['1087', '鑽石糖']],
    ['Groupies吉他手', '陈绮贞', 'Groupies 吉他手', ['還是會寂寞', '華麗的冒險']],
    ['月亮 太阳', '张宇', '月亮、太陽', ['男人的好', '雨一直下']],
    ['Love and FanFan', '范玮琪', 'Love & FanFan', ['F One', 'Faces of FanFan']],
    ['关于你的歌', '李圣杰', '關於妳的歌', ['收放自如', '痴心絕對']],
    ['萧亚轩', '萧亚轩', '蕭亞軒同名專輯', ['紅薔薇', '明天']],
  ])('files "%s" by %s on the catalog\'s "%s"', (folder, artist, title, others) => {
    const results = [
      ...others.map((other, index) => album(`other-${index}`, other, artist)),
      album('it', title, artist),
    ]

    expect(rankScanAlbums(guess(folder, artist), results)[0]).toEqual({
      kind: 'album',
      album: results.at(-1),
      reason: 'title_and_creator',
      best: true,
    })
  })

  it('prefers the album whose title the folder writes exactly', () => {
    const results = [album('short', '知足', '五月天'), album('exact', '知足 最真杰作选', '五月天')]

    expect(filed('知足 最真杰作选', '五月天', results)).toBe('知足 最真杰作选')
  })

  it.each([
    ['溫故知心 第I集', '张宇', '溫故知心'],
    ['太阳巡回演唱会', '陈绮贞', '太陽'],
    ['后青春期的诗 Live', '五月天', '後青春期的詩'],
    ['Shine', '信乐团', 'Shin'],
    ['知足 演唱会精选', '五月天', '知足'],
  ])('leaves "%s" by %s off the catalog\'s "%s", another album of that artist', (folder, artist, title) => {
    expect(filed(folder, artist, [album('it', title, artist)])).toBeNull()
  })

  it('leaves a folder off when its title could be either of two albums of the artist', () => {
    const results = [album('eve', '三面夏娃', '萧亚轩'), album('new', '3面夏娃 新歌', '萧亚轩')]

    expect(filed('三面夏娃 新歌+精选', '萧亚轩', results)).toBeNull()
  })

  it('leaves a title with no letters or digits unmatched', () => {
    expect(filed('……', '张宇', [album('it', '精选', '张宇')])).toBeNull()
    expect(filed('精选', '张宇', [album('it', '……', '张宇')])).toBeNull()
  })

  it('leaves a folder off an album of the same title by another artist', () => {
    expect(filed('男人的好 新歌+精选', '张宇', [album('it', '男人的好', '别人')])).toBeNull()
  })

  it('leaves a folder that credits no artist off a loosely written title', () => {
    expect(filed('男人的好 新歌+精选', null, [album('it', '男人的好', '张宇')])).toBeNull()
  })
})
