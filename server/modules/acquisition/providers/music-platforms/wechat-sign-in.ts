import { z } from 'zod'
import type { ConnectorAuthTransition, MusicPlatformAuth } from '../../ports'

const WECHAT = 'https://open.weixin.qq.com'
const proof = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)
const qrState = z.object({
  key: proof,
  callback: z.string().url(),
  oauthState: proof,
  expiresAt: z.number().int(),
})
type QrState = z.infer<typeof qrState>

function pending(state: QrState, scanned = false): ConnectorAuthTransition {
  return {
    status: 'pending',
    state,
    challenge: {
      type: 'qr',
      format: 'image',
      url: `${WECHAT}/connect/qrcode/${state.key}`,
      purpose: 'login',
      progress: scanned ? 'waiting_confirmation' : 'waiting_scan',
      expiresAt: new Date(state.expiresAt).toISOString(),
    },
  }
}

async function wechatText(url: URL, timeoutMs: number): Promise<string> {
  const reply = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    .then((response) => (response.ok ? response.text() : null))
    .catch(() => null)
  if (reply === null) throw new Error('WeChat could not start or continue the sign-in.')
  return reply
}

export function wechatQrUrl(appId: string, callback: URL): URL {
  const url = new URL('/connect/qrconnect', WECHAT)
  url.search = new URLSearchParams({
    appid: appId,
    redirect_uri: callback.href,
    response_type: 'code',
    scope: 'snsapi_login',
  }).toString()
  return url
}

export function wechatSignIn(
  begin: () => Promise<URL> | URL,
  connect: (callback: URL, code: string) => Promise<ConnectorAuthTransition>,
): MusicPlatformAuth {
  return {
    modes: ['qr'],
    async start({ method }) {
      if (method !== 'qr') throw new Error('This account uses WeChat QR sign-in.')
      const url = await begin()
      if (url.origin !== WECHAT || url.pathname !== '/connect/qrconnect') {
        throw new Error('The music service did not provide a WeChat authorization page.')
      }
      const callback = url.searchParams.get('redirect_uri')
      if (!callback || new URL(callback).protocol !== 'https:') {
        throw new Error('The music service did not provide a secure sign-in callback.')
      }
      const oauthState = crypto.randomUUID()
      url.searchParams.set('state', oauthState)
      const html = await wechatText(url, 12_000)
      const key = proof.safeParse(
        html.match(/["'](?:https:\/\/open\.weixin\.qq\.com)?\/connect\/qrcode\/([A-Za-z0-9_-]+)["']/)?.[1],
      )
      if (!key.success) throw new Error('WeChat did not provide a sign-in QR code.')
      return pending({ key: key.data, callback, oauthState, expiresAt: Date.now() + 3 * 60_000 })
    },
    async continue(rawState, { action }) {
      if (action !== 'poll') throw new Error('This sign-in is waiting for WeChat confirmation.')
      const state = qrState.parse(rawState)
      if (state.expiresAt <= Date.now()) return { status: 'expired' }
      const url = new URL('https://lp.open.weixin.qq.com/connect/l/qrconnect')
      url.searchParams.set('uuid', state.key)
      const reply = await wechatText(url, 35_000)
      const status = reply.match(/\bwx_errcode\s*=\s*(\d+)/)?.[1]
      if (status === '408' || status === '404') return pending(state, status === '404')
      if (status === '402' || status === '403') return { status: 'expired' }
      const code = proof.safeParse(reply.match(/\bwx_code\s*=\s*['"]([A-Za-z0-9_-]+)['"]/)?.[1])
      if (status !== '405' || !code.success) throw new Error('WeChat returned an unexpected sign-in status.')
      const callback = new URL(state.callback)
      callback.searchParams.set('code', code.data)
      callback.searchParams.set('state', state.oauthState)
      return connect(callback, code.data)
    },
  }
}
