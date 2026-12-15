import type { MusicPlatform } from '../../ports'
import { kugouMusicPlatform } from './kugou'
import { kuwoMusicPlatform } from './kuwo'
import { neteaseMusicPlatform } from './netease'
import { qqMusicPlatform } from './qqmusic'

const platforms: readonly MusicPlatform[] = [
  neteaseMusicPlatform,
  qqMusicPlatform,
  kugouMusicPlatform,
  kuwoMusicPlatform,
]

export function createMusicPlatformRegistry(): ReadonlyMap<string, MusicPlatform> {
  return new Map(platforms.map((platform) => [platform.id, platform]))
}
