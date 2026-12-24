import { startGoogleDriveAuthorization } from '@/shared/api'
import { authorizationPopup } from './oauth-popup'

export interface GoogleDriveAuthorization {
  refreshToken: string
  account: string | null
}

const FAILED_MESSAGE = 'The Google authorization could not be completed.'

export async function authorizeGoogleDrive(input: {
  clientId: string
  clientSecret: string
}): Promise<GoogleDriveAuthorization> {
  const message = await authorizationPopup({
    windowName: 'google-drive-authorization',
    channelName: 'google-drive-authorization',
    messageType: 'google-drive-authorization',
    open: async () => (await startGoogleDriveAuthorization(input)).authorizationUrl,
    providerOrigins: ['https://accounts.google.com'],
    blockedMessage: 'The browser blocked the Google authorization window.',
    cancelledMessage: 'The Google authorization window was closed.',
  })
  if (typeof message.refreshToken !== 'string' || !message.refreshToken) throw new Error(FAILED_MESSAGE)
  return {
    refreshToken: message.refreshToken,
    account: typeof message.account === 'string' && message.account ? message.account : null,
  }
}
