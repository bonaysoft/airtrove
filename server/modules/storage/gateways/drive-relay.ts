import type { RegionalRelay } from '../ports'

export function relayFrom(namespace: DurableObjectNamespace): RegionalRelay {
  return (region, window) => (input, init) => {
    const request = new Request(input, init)
    const name = window ? `upload:${region}:${window.session}` : region
    if (window) {
      request.headers.set('X-Airtrove-Part', String(window.part))
      request.headers.set('X-Airtrove-Expiry', String(window.expiresAt))
    }
    return namespace.get(namespace.idFromName(name), { locationHint: region }).fetch(request)
  }
}
