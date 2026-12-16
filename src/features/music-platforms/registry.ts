import type { ConnectorSummary } from '@shared/types/subscriptions'
import { type LucideIcon, Music2 } from 'lucide-react'
import type { ComponentType } from 'react'
import { kugouUi } from './kugou'
import { kuwoUi } from './kuwo'
import { NeteaseConnectorDialog } from './netease'
import { qqMusicUi } from './qqmusic'

export interface MusicPlatformUiModule {
  kind: string
  Icon: LucideIcon
  titleKey: string
  proxy?: boolean
  profiles?: {
    glyphKey: string
    descriptionKey: string
    Configure: ComponentType<{
      connector: ConnectorSummary | null
      onChanged: () => Promise<unknown>
      triggerClassName?: string
    }>
  }
}

export type MusicProfileUiModule = MusicPlatformUiModule & {
  profiles: NonNullable<MusicPlatformUiModule['profiles']>
}

export const musicPlatformUiModules: readonly MusicPlatformUiModule[] = [
  {
    kind: 'netease',
    Icon: Music2,
    titleKey: 'neteaseMusic',
    profiles: {
      glyphKey: 'importNeteaseGlyph',
      descriptionKey: 'neteaseConnectorDescription',
      Configure: NeteaseConnectorDialog,
    },
  },
  qqMusicUi,
  kugouUi,
  kuwoUi,
]

export const musicProfileUiModules = musicPlatformUiModules.filter((module): module is MusicProfileUiModule =>
  Boolean(module.profiles),
)

export function findMusicPlatformUiModule(kind: string): MusicPlatformUiModule | null {
  return musicPlatformUiModules.find((module) => module.kind === kind) ?? null
}
