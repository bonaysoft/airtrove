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

const PASSCODE_PARAMS = ['accessCode', 'shareCode', 'pass_code', 'pwd', 'password', 'receive_code'] as const
const VALID_PASSCODE = /^[a-zA-Z0-9]{3,12}$/u
const TIANYI_SUFFIX = /[（(]访问码[:：]\w+[）)]$/u

interface ParsedShareUrl {
  kind: ShareDriveKind
  code: string
  host: string
  url: URL
  embedded?: string
}

function parseShareUrl(text: string): ParsedShareUrl | null {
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
  if (!code || !/^[\w-]{1,128}$/u.test(code)) return null
  return { kind, code, host, url, ...(embedded === undefined ? {} : { embedded }) }
}

function embeddedPasscode({ embedded, url }: ParsedShareUrl): string | undefined {
  return [
    embedded,
    ...PASSCODE_PARAMS.map((name) => url.searchParams.get(name)),
    url.hash.slice(1),
    url.searchParams
      .keys()
      .next()
      .value?.match(/^提取码[:：](\w+)$/u)?.[1],
  ].find((value): value is string => Boolean(value && VALID_PASSCODE.test(value)))
}

export function parseShareLink(text: string, passcode?: string): ShareLink | null {
  const parsed = parseShareUrl(text)
  if (!parsed || !/^[\w-]{3,128}$/u.test(parsed.code)) return null
  const entered = passcode?.trim()
  if (entered && !VALID_PASSCODE.test(entered)) return null
  const password = entered || embeddedPasscode(parsed)
  return { kind: parsed.kind, code: parsed.code, ...(password ? { passcode: password } : {}) }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment.replaceAll('+', ' '))
  } catch {
    return segment
  }
}

function isPasscodeSegment(segment: string): boolean {
  const key = decodeSegment(segment.split('=', 1)[0] ?? '')
  return (PASSCODE_PARAMS as readonly string[]).includes(key) || /^提取码[:：]\w+$/u.test(key)
}

export function stripShareLinkPasscode(text: string): { url: string; passcode?: string } {
  const parsed = parseShareUrl(text)
  if (!parsed) return { url: text }
  const passcode = embeddedPasscode(parsed)
  if (!passcode) return { url: text }
  const { url, kind, host } = parsed
  if (kind === 'mobile' && host === 'yun.139.com') {
    const hash = url.hash
    const at = hash.indexOf('?')
    if (at !== -1) {
      const base = hash.slice(0, at)
      const kept = hash
        .slice(at + 1)
        .split('&')
        .filter((segment) => !isPasscodeSegment(segment))
      url.hash = kept.length ? `${base}?${kept.join('&')}` : base
    }
  }
  if (kind === 'tianyi') {
    if (url.pathname === '/') {
      const route = decodeURIComponent(url.hash.slice(1))
      const stripped = route.replace(TIANYI_SUFFIX, '')
      if (stripped !== route) url.hash = `#${stripped}`
    } else {
      const path = decodeURIComponent(url.pathname)
      const stripped = path.replace(TIANYI_SUFFIX, '')
      if (stripped !== path) url.pathname = stripped
    }
  }
  if (url.search.length > 1) {
    const bareCode = kind === 'mobile' && host === 'caiyun.139.com' && url.pathname === '/m/i'
    const kept = url.search
      .slice(1)
      .split('&')
      .filter((segment, index) => (bareCode && index === 0 ? true : !isPasscodeSegment(segment)))
    url.search = kept.length ? `?${kept.join('&')}` : ''
  }
  if (VALID_PASSCODE.test(url.hash.slice(1))) url.hash = ''
  return { url: url.toString(), passcode }
}

/** [spec: requests/manual-ingest-attempts] */
export function shareLinkProvider(url: string): string | null {
  return parseShareLink(url)?.kind ?? null
}
