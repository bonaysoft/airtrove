import type { ShareDriveKind } from '@shared/types/storage'

function provider(host: string): ShareDriveKind | undefined {
  switch (host) {
    case 'pan.quark.cn':
      return 'quark'
    case 'drive.uc.cn':
      return 'uc'
    case 'mypikpak.com':
      return 'pikpak'
    case 'guangyapan.com':
      return 'guangya'
    case 'cloud.189.cn':
      return 'tianyi'
    case 'yun.139.com':
    case 'caiyun.139.com':
    case 'caiyun.feixin.10086.cn':
      return 'mobile'
    case '115.com':
    case '115cdn.com':
    case 'anxia.com':
      return '115'
    case 'alipan.com':
    case 'aliyundrive.com':
      return 'aliyundrive'
    case 'pan.baidu.com':
      return 'baidu'
    case '123pan.com':
    case '123pan.cn':
    case '123684.com':
    case '123865.com':
    case '123912.com':
      return '123pan'
  }
}

export interface ShareLink {
  kind: ShareDriveKind
  code: string
  passcode?: string
}

export function parseShareLink(text: string, passcode?: string): ShareLink | null {
  const raw = text.trim()
  if (!/^https?:\/\/[a-z0-9.-]+(?::\d+)?[/?#]/i.test(raw) || /[\\\p{Cc}]|\/(?:\.|%2e){1,2}(?:[/?#]|$)/iu.test(raw))
    return null
  const url = URL.parse(raw)
  if (!url || url.port) return null
  const host = url.hostname.replace(/^www\./u, '')
  const kind = provider(host)
  if (!kind) return null
  let code: string | undefined
  let embedded: string | undefined
  if (kind === 'mobile') {
    if (host === 'yun.139.com') {
      const match = /^\/shareweb\/?#\/w\/i\/(\w+)\/?(?:\?(.*))?$/u.exec(url.pathname + url.hash)
      if (!match) return null
      code = match[1]
      embedded = new URLSearchParams(match[2]).get('pwd') ?? undefined
    } else if (host === 'caiyun.139.com') {
      code = url.pathname === '/m/i' ? url.search.slice(1).split('&')[0] : /^\/w\/i\/(\w+)\/?$/u.exec(url.pathname)?.[1]
    } else code = /^\/(\w+)\/?$/u.exec(url.pathname)?.[1]
  } else if (kind === 'tianyi') {
    const route = url.pathname === '/' ? url.hash.slice(1) : url.pathname
    if (/%2f/iu.test(route)) return null
    let path: string
    try {
      path = decodeURIComponent(route)
    } catch {
      return null
    }
    if (path === '/web/share') {
      const codes = url.searchParams.getAll('code')
      if (codes.length !== 1) return null
      code = codes[0]
    } else {
      const match = path.match(/^\/t\/(\w+)\/?(?:[（(]访问码[:：](\w+)[）)])?$/u)
      if (!match) return null
      code = match[1]
      embedded = match[2]
    }
  } else {
    code = (kind === 'pikpak' ? /^\/s\/([\w-]+)(?:\/[\w-]+)?\/?$/u : /^\/s\/([\w-]+)\/?$/u).exec(url.pathname)?.[1]
  }
  if (!code || !/^[\w-]{3,128}$/u.test(code)) return null
  const entered = passcode?.trim()
  const validPasscode = /^[a-zA-Z0-9]{3,12}$/u
  if (entered && !validPasscode.test(entered)) return null
  const password =
    entered ||
    [
      embedded,
      ...['accessCode', 'shareCode', 'pass_code', 'pwd', 'password', 'receive_code'].map((name) =>
        url.searchParams.get(name),
      ),
      url.hash.slice(1),
      url.searchParams
        .keys()
        .next()
        .value?.match(/^提取码[:：](\w+)$/u)?.[1],
    ].find((value) => value && validPasscode.test(value))
  return { kind, code, ...(password ? { passcode: password } : {}) }
}

/** [spec: requests/manual-ingest-attempts] */
export function shareLinkProvider(url: string): string | null {
  return parseShareLink(url)?.kind ?? null
}
