import { z } from 'zod'
import {
  accountFromCookies,
  decodeCookie,
  finishMusicWebLogin,
  UnexpectedMusicWebLoginTarget,
  webAccount,
} from '../music-web-session'
import { wechatSignIn } from '../wechat-sign-in'

const LOGIN = 'https://openplat-user.kugou.com'
const COOKIE_NAMES = new Set(['KuGoo', 'kg_mid', 'kg_dfid'])
const LOGIN_HOSTS = new Set(['openplat-user.kugou.com', 'www.kugou.com', 'm.kugou.com'])
function isLoginTarget(url: URL) {
  return LOGIN_HOSTS.has(url.hostname) || (url.hostname === 'cross.kugou.com' && url.pathname === '/callmsg/')
}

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
    const reply = await finishMusicWebLogin(callback, isLoginTarget).catch((error: unknown) => {
      if (!(error instanceof UnexpectedMusicWebLoginTarget)) throw error
      console.warn(
        JSON.stringify({ event: 'kugou.sign-in.redirect-rejected', host: error.hostname, scheme: error.protocol }),
      )
      return null
    })
    if (!reply) return { status: 'failed' }
    const { cookies, data } = reply
    const webCookie = cookies.find(({ name }) => name === 'KuGoo')?.value
    const fields = new URLSearchParams(decodeCookie(webCookie ?? ''))
    const response = loginResult.safeParse(data)
    const id = fields.get('KugooID') ?? (response.success ? response.data.data.userid : '')
    const token = fields.get('t') ?? (response.success ? response.data.data.token : '')
    const name = fields.get('NickName') ?? (response.success ? (response.data.data.nickname ?? '') : '')
    const fallbackCookie = new URLSearchParams({ KugooID: id, t: token }).toString()
    const fallback = response.success ? { KuGoo: fallbackCookie } : undefined
    const credentials = token ? accountFromCookies(cookies, COOKIE_NAMES, 'wwwapi.kugou.com', id, name, fallback) : null
    const account = webAccount(credentials)
    if (!account || !credentials?.cookies.KuGoo) {
      console.warn(
        JSON.stringify({
          event: 'kugou.sign-in.credentials-missing',
          hasAccountId: Boolean(id),
          hasToken: Boolean(token),
          hasWebCookie: Boolean(webCookie),
        }),
      )
      return { status: 'failed' }
    }
    return { status: 'connected', credentials, account }
  },
)
