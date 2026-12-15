import { accountAvatar } from '../account-avatar'
import { accountFromCookies, decodeCookie, finishMusicWebLogin, webAccount } from '../music-web-session'
import { wechatQrUrl, wechatSignIn } from '../wechat-sign-in'

const LOGIN = 'https://i.kuwo.cn'
const COOKIE_NAMES = new Set(['userid', 'uid', 'sid', 'websid', 'uname', 'username', 't3'])
const LOGIN_HOSTS = new Set(['i.kuwo.cn', 'www.kuwo.cn'])
const CALLBACK = '/US/platform/WeixinCallback.jsp'
const KUWO_ORIGIN = 'https://www.kuwo.cn'

export const kuwoAuth = wechatSignIn(
  () => {
    const callback = new URL(CALLBACK, LOGIN)
    callback.search = new URLSearchParams({ f: 'web', callbackUrl: `${KUWO_ORIGIN}/callback` }).toString()
    return wechatQrUrl('wx41c1275bb3e28427', callback)
  },
  async (callback) => {
    if (callback.origin !== LOGIN || callback.pathname !== CALLBACK) {
      throw new Error('Kuwo returned an unexpected sign-in callback.')
    }
    const { cookies } = await finishMusicWebLogin(callback, (url) => LOGIN_HOSTS.has(url.hostname))
    const fields = new Map(cookies.map(({ name, value }) => [name, decodeCookie(value)]))
    const id = fields.get('userid') ?? fields.get('uid') ?? ''
    const token = fields.get('websid') ?? fields.get('sid')
    if (!id || !token) return { status: 'expired' }
    const credentials = accountFromCookies(
      cookies,
      COOKIE_NAMES,
      'wapi.kuwo.cn',
      id,
      fields.get('uname3')?.trim() || fields.get('uname')?.trim() || fields.get('username')?.trim() || '',
    )
    const account = webAccount(credentials)
    return account && (credentials?.cookies.sid || credentials?.cookies.websid)
      ? {
          status: 'connected',
          credentials,
          account: { ...account, avatarUrl: accountAvatar(fields.get('pic3'), ['kuwo.cn', 'qlogo.cn']) },
        }
      : { status: 'expired' }
  },
)
