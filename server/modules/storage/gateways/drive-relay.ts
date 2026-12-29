import type { RelayRegion } from '@shared/types/storage'

export function relayFrom(namespace: DurableObjectNamespace): (region: RelayRegion) => typeof fetch {
  return (region) => (input, init) =>
    namespace.get(namespace.idFromName(region), { locationHint: region }).fetch(new Request(input, init))
}
