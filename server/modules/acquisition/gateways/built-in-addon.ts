import type { ConnectorConfig, IndexerGateway, IndexerSearchInput, IndexerSearchPage } from '../ports'
import {
  ANYNAB_API_VERSION,
  type AnynabManifestInput,
  type AnynabPage,
  capabilitiesOf,
  manifestSchema,
  pageOf,
  searchAllPages,
  searchParams,
} from './anynab-mapping'

export interface BuiltInAddon {
  manifest: Omit<AnynabManifestInput, 'apiVersions' | 'auth' | 'config'>
  probe: Record<string, string>
  search(endpoint: string, params: URLSearchParams): Promise<AnynabPage>
}

// [spec: indexing/anynab/built-in-addons]
export function builtInAddonGateway(addon: BuiltInAddon): IndexerGateway {
  const manifest = manifestSchema.parse({
    ...addon.manifest,
    apiVersions: [ANYNAB_API_VERSION],
    auth: 'none',
    config: [],
  })
  const capabilities = { ...capabilitiesOf(manifest), routed: false }

  async function searchOnce(
    config: ConnectorConfig,
    input: IndexerSearchInput,
    cursor: string | undefined,
  ): Promise<IndexerSearchPage> {
    const params = searchParams(manifest, input)
    if (!params) return { items: [], more: false }
    if (cursor) params.set('cursor', cursor)
    return pageOf(manifest, await addon.search(config.endpoint, params), input, params, (_release, link) => link)
  }

  const searchAll = (config: ConnectorConfig, input: IndexerSearchInput) =>
    searchAllPages((cursor) => searchOnce(config, input, cursor))

  return {
    capabilities: async () => capabilities,
    searchAll,
    async search(config, input) {
      return (await searchAll(config, input)).items
    },
    async probe(config) {
      const params = new URLSearchParams(addon.probe)
      pageOf(manifest, await addon.search(config.endpoint, params), { query: '' }, params, (_r, link) => link)
    },
    matchesDownloadUrl: () => false,
    resolveDownloadSource: async () => null,
  }
}
