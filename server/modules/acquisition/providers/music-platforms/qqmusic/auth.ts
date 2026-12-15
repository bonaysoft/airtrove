import { z } from 'zod'
import { MusicResourceUnavailableError } from '../../../ports'
import { wechatQrUrl, wechatSignIn } from '../wechat-sign-in'
import { musicCredentials, QQ_MUSIC_ORIGIN, type QqMusicCredentials, qqMusicCall } from './client'

const QQ_MUSIC_WECHAT_APP = 'wx48db31d50e334801'

const loginResult = z.object({
  musicid: z.union([z.string(), z.number().int().positive()]).transform(String),
  musickey: z.string(),
  keyExpiresIn: z.number().int().positive().optional(),
})
const profileResult = z.object({ info: z.object({ nick: z.string().trim().min(1) }) })

export async function readQqMusicAccount(account: QqMusicCredentials | null) {
  if (!account) return null
  try {
    const result = profileResult.safeParse(
      await qqMusicCall('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, account),
    )
    if (!result.success) throw new Error('QQ Music returned an unexpected account profile.')
    return { externalAccountId: account.musicId, displayName: result.data.info.nick, avatarUrl: null }
  } catch (error) {
    if (error instanceof MusicResourceUnavailableError && error.availability.reason === 'authentication_required') {
      return null
    }
    throw error
  }
}

export const qqMusicAuth = wechatSignIn(
  () => wechatQrUrl(QQ_MUSIC_WECHAT_APP, new URL('/portal/wx_redirect.html?login_type=2', QQ_MUSIC_ORIGIN)),
  async (_callback, code) => {
    const result = loginResult.safeParse(
      await qqMusicCall('music.login.LoginServer', 'Login', { code, strAppid: QQ_MUSIC_WECHAT_APP }, null),
    )
    if (!result.success) throw new Error('QQ Music did not establish a session.')
    const { musicid, musickey, keyExpiresIn } = result.data
    const credentials = musicCredentials.safeParse({
      musicId: musicid,
      musicKey: musickey,
      expiresAt: keyExpiresIn ? Date.now() + keyExpiresIn * 1000 : null,
    })
    if (!credentials.success) throw new Error('QQ Music did not establish a session.')
    const account = await readQqMusicAccount(credentials.data)
    if (!account) return { status: 'expired' }
    return { status: 'connected', credentials: credentials.data, account }
  },
)
