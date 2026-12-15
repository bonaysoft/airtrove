import { z } from 'zod'
import { accountAvatar } from '../account-avatar'
import {
  accountFromCookies,
  decodeCookie,
  finishMusicWebLogin,
  type MusicWebCredentials,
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
  data: z.object({
    userid: accountId,
    token: z.string().min(1),
    nickname: z.string().optional(),
    pic: z.unknown().optional(),
  }),
})

function kugouCookie(value = '') {
  return new URLSearchParams(value.includes('=') ? value : decodeCookie(value))
}

function kugouName(value: string) {
  return value.replace(/%u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).trim()
}

function kugouAvatar(value: unknown) {
  const filename = typeof value === 'string' && /^\d{8}[\w-]*\.(?:jpe?g|png|webp)$/i.test(value) ? value : null
  const url = filename ? `https://imgessl.kugou.com/kugouicon/165/${filename.slice(0, 8)}/${filename}` : value
  return accountAvatar(url, ['kugou.com', 'kgimg.com', 'qlogo.cn'])
}

export function readKugouAccount(credentials: MusicWebCredentials | null) {
  const account = webAccount(credentials)
  if (!account || !credentials) return null
  const fields = kugouCookie(credentials.cookies.KuGoo)
  return {
    ...account,
    displayName: kugouName(account.displayName) || account.externalAccountId,
    avatarUrl: kugouAvatar(fields.get('Pic')),
  }
}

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
    const fields = kugouCookie(webCookie)
    const response = loginResult.safeParse(data)
    const id = fields.get('KugooID') ?? (response.success ? response.data.data.userid : '')
    const token = fields.get('t') ?? (response.success ? response.data.data.token : '')
    const cookieName = kugouName(fields.get('NickName') ?? '')
    const profile = response.success ? response.data.data : null
    const name = cookieName && cookieName !== id ? cookieName : kugouName(profile?.nickname ?? '') || cookieName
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
    return {
      status: 'connected',
      credentials,
      account: { ...account, avatarUrl: kugouAvatar(fields.get('Pic')) ?? kugouAvatar(profile?.pic) },
    }
  },
)
