import type { IndexerKind } from '@shared/types/acquisition'
import type { IndexerGateway } from '../ports'
import { anynabIndexerGateway } from './anynab'
import { knabenIndexerGateway } from './knaben'
import { prowlarrIndexerGateway } from './prowlarr'
import { subsPleaseIndexerGateway } from './subsplease'
import { torrentsCsvIndexerGateway } from './torrentscsv'
import { torznabIndexerGateway } from './torznab'
import { ytsIndexerGateway } from './yts'

export const indexerGateways: Record<IndexerKind, IndexerGateway> = {
  prowlarr: prowlarrIndexerGateway,
  knaben: knabenIndexerGateway,
  jackett: torznabIndexerGateway,
  torznab: torznabIndexerGateway,
  anynab: anynabIndexerGateway,
  yts: ytsIndexerGateway,
  torrentscsv: torrentsCsvIndexerGateway,
  subsplease: subsPleaseIndexerGateway,
}
