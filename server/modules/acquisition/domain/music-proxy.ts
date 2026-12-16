export const MUSIC_PROXY_PROTOCOLS = ['http', 'socks5'] as const

export interface MusicProxy {
  protocol: (typeof MUSIC_PROXY_PROTOCOLS)[number]
  hostname: string
  port: number
  username: string
  password: string
}

const DEFAULT_PORTS: Record<MusicProxy['protocol'], number> = { http: 80, socks5: 1080 }

export function parseMusicProxy(value: string): MusicProxy | null {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  const protocol = MUSIC_PROXY_PROTOCOLS.find((candidate) => url.protocol === `${candidate}:`)
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1')
  if (!protocol || !hostname || !['', '/'].includes(url.pathname) || url.search || url.hash) return null
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[protocol]
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  try {
    return {
      protocol,
      hostname,
      port,
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    }
  } catch {
    return null
  }
}

export function describeMusicProxy(proxy: MusicProxy): string {
  const host = proxy.hostname.includes(':') ? `[${proxy.hostname}]` : proxy.hostname
  return `${proxy.protocol}://${host}:${proxy.port}`
}
