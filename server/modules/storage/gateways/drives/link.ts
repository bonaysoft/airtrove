import type { ShareDriveKind } from '@shared/types/storage'

const providers = new Map<string, ShareDriveKind>([
  ['pan.quark.cn', 'quark'],
  ['drive.uc.cn', 'uc'],
  ['pan.xunlei.com', 'xunlei'],
  ['mypikpak.com', 'pikpak'],
  ['guangyapan.com', 'guangya'],
  ['cloud.189.cn', 'tianyi'],
  ['yun.139.com', 'mobile'],
  ['caiyun.139.com', 'mobile'],
  ['caiyun.feixin.10086.cn', 'mobile'],
  ['115.com', '115'],
  ['115cdn.com', '115'],
  ['anxia.com', '115'],
  ['alipan.com', 'aliyundrive'],
  ['aliyundrive.com', 'aliyundrive'],
  ['pan.baidu.com', 'baidu'],
  ['123pan.com', '123pan'],
  ['123pan.cn', '123pan'],
  ['123684.com', '123pan'],
  ['123865.com', '123pan'],
  ['123912.com', '123pan'],
])

export interface ShareLink {
  kind: ShareDriveKind
  code: string
  passcode?: string
}

const validPasscode = /^[a-z0-9]{3,12}$/iu

export function parseShareLink(text: string, passcode?: string): ShareLink | null {
  const raw = text.trim()
  if (!raw || /\\|\/(?:\.|%2e){1,2}(?:\/|$)/iu.test(raw)) return null
  const url = URL.parse(raw)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
  const host = url.hostname.replace(/^www\./u, '')
  const kind = providers.get(host)
  if (!kind) return null
  let code: string | undefined
  let embedded: string | undefined
  if (kind === 'mobile') {
    if (host === 'yun.139.com') {
      code = /^\/shareweb\/?#\/w\/i\/(\w+)\/?(?:\?.*)?$/u.exec(url.pathname + url.hash)?.[1]
      embedded = new URLSearchParams(url.hash.split('?')[1]).get('pwd') ?? undefined
    } else if (host === 'caiyun.139.com') {
      code = url.pathname === '/m/i' ? url.search.slice(1).split('&')[0] : /^\/w\/i\/(\w+)\/?$/u.exec(url.pathname)?.[1]
    } else code = /^\/(\w+)\/?$/u.exec(url.pathname)?.[1]
  } else if (kind === 'tianyi') {
    let path: string
    try {
      path = decodeURIComponent(url.pathname === '/' ? url.hash.slice(1) : url.pathname)
    } catch {
      return null
    }
    const match = /^\/t\/(\w+)\/?(?:[（(]访问码[:：](\w+)[）)])?$/u.exec(path)
    code = path === '/web/share' ? (url.searchParams.get('code') ?? undefined) : match?.[1]
    embedded = match?.[2]
  } else {
    code = (kind === 'pikpak' ? /^\/s\/([\w-]+)(?:\/[\w-]+)?\/?$/u : /^\/s\/([\w-]+)\/?$/u).exec(url.pathname)?.[1]
  }
  if (!code || !/^[\w-]{3,128}$/u.test(code)) return null
  const entered = passcode?.trim()
  if (entered && !validPasscode.test(entered)) return null
  const password =
    entered ||
    [
      embedded,
      ...['accessCode', 'shareCode', 'pass_code', 'pwd', 'password', 'receive_code'].map((name) =>
        url.searchParams.get(name),
      ),
      url.hash.slice(1),
      /^提取码[:：](\w+)$/u.exec([...url.searchParams.keys()][0] ?? '')?.[1],
    ].find((value) => value && validPasscode.test(value))
  return { kind, code, ...(password ? { passcode: password } : {}) }
}
