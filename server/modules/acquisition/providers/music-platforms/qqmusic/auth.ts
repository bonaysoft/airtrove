import { z } from 'zod'
import { MusicResourceUnavailableError } from '../../../ports'
import { accountAvatar } from '../account-avatar'
import { directFetch } from '../proxy-fetch'
import { wechatQrUrl, wechatSignIn } from '../wechat-sign-in'
import {
  exchangeQqMusicWechatCode,
  musicCredentials,
  QQ_MUSIC_ORIGIN,
  type QqMusicConnection,
  qqMusicCall,
} from './client'

const QQ_MUSIC_WECHAT_APP = 'wx48db31d50e334801'

const loginFields = z.record(z.string(), z.unknown())
const profileResult = z.object({ info: z.object({ nick: z.string().trim().min(1), logo: z.unknown().optional() }) })

function normalizeMusicId(value: unknown): string | undefined {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) return undefined
  return String(value).replace(/^o?0*/, '')
}

export async function readQqMusicAccount(connection: QqMusicConnection) {
  const { account } = connection
  if (!account) return null
  try {
    const result = profileResult.safeParse(
      await qqMusicCall('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, connection),
    )
    if (!result.success) throw new Error('QQ Music returned an unexpected account profile.')
    const { nick, logo } = result.data.info
    return {
      externalAccountId: account.musicId,
      displayName: nick,
      avatarUrl: accountAvatar(logo, ['qq.com', 'qlogo.cn']),
    }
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
    const { data, cookies } = await exchangeQqMusicWechatCode(code, QQ_MUSIC_WECHAT_APP)
    const fields = loginFields.safeParse(data).data ?? {}
    const musicId = [
      fields.str_musicid,
      fields.musicid,
      fields.uin,
      cookies.get('qqmusic_uin'),
      cookies.get('wxuin'),
      cookies.get('uin'),
    ]
      .map(normalizeMusicId)
      .find((value) => musicCredentials.shape.musicId.safeParse(value).success)
    const musicKey = [fields.musickey, fields.music_key, cookies.get('qm_keyst'), cookies.get('qqmusic_key')].find(
      (value) => musicCredentials.shape.musicKey.safeParse(value).success,
    )
    const lifetime = z
      .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
      .safeParse(fields.keyExpiresIn).data
    const expiresAt = lifetime && lifetime > 0 ? Date.now() + lifetime * 1000 : null
    const credentials = musicCredentials.safeParse({
      musicId,
      musicKey,
      expiresAt: expiresAt !== null && Number.isSafeInteger(expiresAt) ? expiresAt : null,
    })
    if (!credentials.success) {
      console.warn(
        JSON.stringify({
          event: 'qqmusic.sign-in.credentials-missing',
          hasMusicId: !!musicId,
          hasMusicKey: !!musicKey,
        }),
      )
      return { status: 'failed' }
    }
    const account = await readQqMusicAccount({ account: credentials.data, send: directFetch })
    if (!account) return { status: 'failed' }
    return { status: 'connected', credentials: credentials.data, account }
  },
)
