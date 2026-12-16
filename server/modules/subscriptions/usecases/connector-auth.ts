import type { ConnectorProviderSummary } from '@shared/types/subscriptions'
import { musicConnectorDefinition } from './connectors'
import type { Deps } from './deps'

export function listConnectorProviders(deps: Deps): ConnectorProviderSummary[] {
  return [
    ...[...deps.musicProfileSources.keys()].map((kind) => ({ kind, ...musicConnectorDefinition(deps, kind) })),
    ...(deps.trakt ? [{ kind: 'trakt', authModes: ['device'], capabilities: ['library.import' as const] }] : []),
  ]
}
