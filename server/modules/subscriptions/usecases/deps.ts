import type { RequestsDeps } from '@server/modules/requests'
import type {
  ConnectorLoginAttemptsRepo,
  ConnectorsRepo,
  ImportListFetcher,
  LibraryEntryImporter,
  MusicProfileSource,
  SubscriptionsRepo,
  TraktGateway,
} from '../ports'

export type Deps = RequestsDeps & {
  subscriptionsRepo: SubscriptionsRepo
  connectorsRepo: ConnectorsRepo
  connectorLoginAttemptsRepo: ConnectorLoginAttemptsRepo

  libraryImporters: { douban: LibraryEntryImporter }
  importListFetcher: ImportListFetcher
  trakt?: TraktGateway
  musicProfileSources: ReadonlyMap<string, MusicProfileSource>
}
