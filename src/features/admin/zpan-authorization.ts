import { authorizationPopup } from './oauth-popup'

export type ZpanAuthorizationResult = { endpoint: string; authorization: string }

const FAILED_MESSAGE = 'The ZPan authorization could not be completed.'

export async function authorizeZpan(endpoint: string): Promise<ZpanAuthorizationResult> {
  const message = await authorizationPopup({
    windowName: 'zpan-authorization',
    channelName: 'zpan-authorization',
    messageType: 'zpan-authorization',
    open: () => `/api/storages/zpan/authorize?${new URLSearchParams({ endpoint }).toString()}`,
    providerOrigins: [],
    blockedMessage: 'The browser blocked the ZPan authorization window.',
    cancelledMessage: 'The ZPan authorization window was closed.',
  })
  if (typeof message.endpoint !== 'string' || typeof message.authorization !== 'string') {
    throw new Error(FAILED_MESSAGE)
  }
  return { endpoint: message.endpoint, authorization: message.authorization }
}
