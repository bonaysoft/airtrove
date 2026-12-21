import type { LiveEvent } from '@shared/types/platform'
import type { LiveAudience, LiveCloseTarget } from '../ports'
import { LIVE_HUB_NAME } from '../ports'

export function createLiveHubGateway(namespace: DurableObjectNamespace) {
  const stub = () => namespace.get(namespace.idFromName(LIVE_HUB_NAME))
  return {
    async publish(event: LiveEvent, audience: LiveAudience) {
      const response = await stub().fetch('https://live-hub.internal/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, audience }),
      })
      if (!response.ok) throw new Error(`LiveHub publish failed with HTTP ${response.status}.`)
      return (await response.json()) as { listeners: number }
    },
    async close(target: LiveCloseTarget) {
      const response = await stub().fetch('https://live-hub.internal/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(target),
      })
      if (!response.ok) throw new Error(`LiveHub close failed with HTTP ${response.status}.`)
      return (await response.json()) as { closed: number }
    },
  }
}
