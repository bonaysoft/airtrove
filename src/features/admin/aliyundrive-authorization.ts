import { startAliyunDriveAuthorization } from '@/shared/api'
import { authorizationPopup } from './oauth-popup'

export interface AliyunDriveAuthorization {
  authorization: string
  account: string | null
}

const FAILED_MESSAGE = 'The Aliyun Drive authorization could not be completed.'

export async function authorizeAliyunDrive(input: {
  clientId: string
  clientSecret: string
}): Promise<AliyunDriveAuthorization> {
  const message = await authorizationPopup({
    windowName: 'aliyundrive-authorization',
    channelName: 'aliyundrive-authorization',
    messageType: 'aliyundrive-authorization',
    open: async () => (await startAliyunDriveAuthorization(input)).authorizationUrl,
    providerOrigins: ['https://openapi.alipan.com'],
    blockedMessage: 'The browser blocked the Aliyun Drive authorization window.',
    cancelledMessage: 'The Aliyun Drive authorization window was closed.',
  })
  if (typeof message.authorization !== 'string' || !message.authorization) throw new Error(FAILED_MESSAGE)
  return {
    authorization: message.authorization,
    account: typeof message.account === 'string' && message.account ? message.account : null,
  }
}
