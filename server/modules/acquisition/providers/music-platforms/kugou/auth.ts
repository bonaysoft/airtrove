import { z } from 'zod'
import { accountFromCookies, decodeCookie, finishMusicWebLogin, webAccount } from '../music-web-session'
import { wechatSignIn } from '../wechat-sign-in'

const LOGIN = 'https://openplat-user.kugou.com'
const COOKIE_NAMES = new Set(['KuGoo', 'kg_mid', 'kg_dfid'])
const LOGIN_HOSTS = new Set(['openplat-user.kugou.com', 'www.kugou.com', 'm.kugou.com'])
const accountId = z.union([z.string(), z.number().int().positive()]).transform(String)
const loginResult = z.object({
  status: z.literal(1),
  data: z.object({ userid: accountId, token: z.string().min(1), nickname: z.string().optional() }),
})

export const kugouAuth = wechatSignIn(
  async () => {
    const response = await fetch(`${LOGIN}/weixin/index.php?ktype=0&appid=1058`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    const location = response?.headers.get('Location')
    await response?.body?.cancel().catch(() => undefined)
    if (!location || !response || response.status < 300 || response.status > 399) {
      throw new Error('Kugou did not start WeChat sign-in.')
    }
    const url = new URL(location)
    const callback = new URL(url.searchParams.get('redirect_uri') ?? '')
    if (callback.hostname !== 'openplat-user.kugou.com' || callback.pathname !== '/wechat_callback') {
      throw new Error('Kugou returned an unexpected sign-in callback.')
    }
    callback.protocol = 'https:'
    url.searchParams.set('redirect_uri', callback.href)
    return url
  },
  async (callback) => {
    if (callback.origin !== LOGIN || callback.pathname !== '/wechat_callback') {
      throw new Error('Kugou returned an unexpected sign-in callback.')
    }
    const { cookies, data } = await finishMusicWebLogin(callback, LOGIN_HOSTS)
    const webCookie = cookies.find(({ name }) => name === 'KuGoo')?.value
    const fields = new URLSearchParams(decodeCookie(webCookie ?? ''))
    const response = loginResult.safeParse(data)
    const id = fields.get('KugooID') ?? (response.success ? response.data.data.userid : '')
    const token = fields.get('t') ?? (response.success ? response.data.data.token : '')
    const name = fields.get('NickName') ?? (response.success ? (response.data.data.nickname ?? '') : '')
    if (!token || !id) return { status: 'expired' }
    const fallbackCookie = new URLSearchParams({ KugooID: id, t: token }).toString()
    const fallback = response.success ? { KuGoo: fallbackCookie } : undefined
    const credentials = accountFromCookies(cookies, COOKIE_NAMES, 'wwwapi.kugou.com', id, name, fallback)
    const account = webAccount(credentials)
    return account && credentials?.cookies.KuGoo ? { status: 'connected', credentials, account } : { status: 'expired' }
  },
)
