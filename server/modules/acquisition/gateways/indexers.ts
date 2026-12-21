import type { IndexerKind } from '@shared/types/acquisition'
import type { IndexerGateway } from '../ports'
import { knabenAddon } from './addons/knaben'
import { subsPleaseAddon } from './addons/subsplease'
import { torrentsCsvAddon } from './addons/torrentscsv'
import { ytsAddon } from './addons/yts'
import { anynabIndexerGateway } from './anynab'
import { builtInAddonGateway } from './built-in-addon'
import { prowlarrIndexerGateway } from './prowlarr'
import { newznabIndexerGateway, torznabIndexerGateway } from './znab'

export const indexerGateways: Record<IndexerKind, IndexerGateway> = {
  prowlarr: prowlarrIndexerGateway,
  knaben: builtInAddonGateway(knabenAddon),
  jackett: torznabIndexerGateway,
  torznab: torznabIndexerGateway,
  newznab: newznabIndexerGateway,
  anynab: anynabIndexerGateway,
  yts: builtInAddonGateway(ytsAddon),
  torrentscsv: builtInAddonGateway(torrentsCsvAddon),
  subsplease: builtInAddonGateway(subsPleaseAddon),
}
