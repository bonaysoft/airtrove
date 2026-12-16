import { musicPlatformConnectorDefinition } from '@server/modules/acquisition'
import type { ConnectorProviderSummary } from '@shared/types/subscriptions'
import type { Deps } from './deps'

export function listConnectorProviders(deps: Deps): ConnectorProviderSummary[] {
  return [
    ...[...deps.musicPlatforms.values()]
      .filter((platform) => platform.capabilities.includes('profiles'))
      .map((platform) => ({ kind: platform.id, ...musicPlatformConnectorDefinition(platform) })),
    ...(deps.trakt ? [{ kind: 'trakt', authModes: ['device'], capabilities: ['library.import' as const] }] : []),
  ]
}
