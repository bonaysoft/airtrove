const POPUP_FEATURES = 'popup,width=520,height=720'
const CLOSED_POLL_MS = 500
const CLOSED_SETTLE_MS = 1500

export class AuthorizationCancelled extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthorizationCancelled'
  }
}

interface AuthorizationPopupInput {
  windowName: string
  channelName: string
  messageType: string
  open: () => string | Promise<string>
  providerOrigins: readonly string[]
  blockedMessage: string
  cancelledMessage: string
}

export function authorizationPopup(input: AuthorizationPopupInput): Promise<Record<string, unknown>> {
  const opened = window.open('', input.windowName, POPUP_FEATURES)
  if (!opened) return Promise.reject(new Error(input.blockedMessage))
  const popup: Window = opened

  return new Promise((resolve, reject) => {
    let settled = false

    const closedPoll = window.setInterval(() => {
      if (!popup.closed) return
      window.clearInterval(closedPoll)
      window.setTimeout(() => {
        finish(new AuthorizationCancelled(input.cancelledMessage))
      }, CLOSED_SETTLE_MS)
    }, CLOSED_POLL_MS)

    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(input.channelName)
    channel?.addEventListener('message', (event) => settle(event.data))

    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== popup) return
      settle(event.data)
    }

    function settle(data: unknown) {
      if (settled || !data || typeof data !== 'object') return
      const message = data as Record<string, unknown>
      if (message.type !== input.messageType) return
      if (typeof message.error === 'string' && message.error) {
        finish(new Error(message.error))
        return
      }
      finish(null, message)
    }

    function finish(error: Error | null, message?: Record<string, unknown>) {
      if (settled) return
      settled = true
      window.clearInterval(closedPoll)
      window.removeEventListener('message', onMessage)
      channel?.close()
      if (error) reject(error)
      else resolve(message ?? {})
    }

    function navigate(href: string) {
      if (settled) return
      try {
        popup.location.replace(trustedTarget(href, input.providerOrigins))
      } catch (error) {
        fail(error)
      }
    }

    function fail(error: unknown) {
      popup.close()
      finish(error instanceof Error ? error : new Error(input.blockedMessage))
    }

    window.addEventListener('message', onMessage)
    Promise.resolve().then(input.open).then(navigate, fail)
  })
}

function trustedTarget(target: string, providerOrigins: readonly string[]): string {
  const url = new URL(target, window.location.origin)
  if (url.origin !== window.location.origin && !providerOrigins.includes(url.origin)) {
    throw new Error('The authorization pointed at another site.')
  }
  return url.toString()
}
