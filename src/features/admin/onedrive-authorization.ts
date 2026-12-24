import { startOneDriveAuthorization } from '@/shared/api'
import { authorizationPopup } from './oauth-popup'

export interface OneDriveAuthorization {
  refreshToken: string
  account: string | null
}

const FAILED_MESSAGE = 'The Microsoft authorization could not be completed.'

export async function authorizeOneDrive(input: {
  clientId: string
  clientSecret?: string
  tenantId?: string
}): Promise<OneDriveAuthorization> {
  const message = await authorizationPopup({
    windowName: 'onedrive-authorization',
    channelName: 'onedrive-authorization',
    messageType: 'onedrive-authorization',
    open: async () => (await startOneDriveAuthorization(input)).authorizationUrl,
    providerOrigins: ['https://login.microsoftonline.com'],
    blockedMessage: 'The browser blocked the Microsoft authorization window.',
    cancelledMessage: 'The Microsoft authorization window was closed.',
  })
  if (typeof message.refreshToken !== 'string' || !message.refreshToken) throw new Error(FAILED_MESSAGE)
  return {
    refreshToken: message.refreshToken,
    account: typeof message.account === 'string' && message.account ? message.account : null,
  }
}
