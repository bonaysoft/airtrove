import { readBoundedBody } from '@server/kernel/bounded-body'
import { z } from 'zod'
import type { ConnectedMusicAccount } from '../../ports'

const cookieValue = z.string().regex(/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/)
export const musicWebCredentials = z.object({
  accountId: z.string().regex(/^[1-9]\d{0,19}$/),
  name: z.string().max(200),
  cookies: z.record(z.string().regex(/^[a-zA-Z0-9_-]+$/), cookieValue),
  expiresAt: z.number().int().nullable(),
})
export type MusicWebCredentials = z.infer<typeof musicWebCredentials>

interface LoginCookie {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
  expiresAt: number | null
}

function matchesHost(host: string, domain: string) {
  return host === domain || host.endsWith(`.${domain}`)
}

export function readLoginCookie(header: string, url: URL): LoginCookie | null {
  const [pair, ...attributes] = header.split(/;\s*/)
  const separator = pair?.indexOf('=') ?? -1
  if (!pair || separator < 1) return null
  const values = new Map(
    attributes.map((attribute) => {
      const at = attribute.indexOf('=')
      return [
        at === -1 ? attribute.toLowerCase() : attribute.slice(0, at).toLowerCase(),
        at === -1 ? '' : attribute.slice(at + 1),
      ]
    }),
  )
  const domain = values.get('domain')?.replace(/^\./, '').toLowerCase()
  if (domain && !matchesHost(url.hostname, domain)) return null
  const age = values.get('max-age')
  const expires = values.get('expires')
  const expiresAt = age ? Date.now() + Number(age) * 1000 : expires ? Date.parse(expires) : NaN
  return {
    name: pair.slice(0, separator),
    value: pair.slice(separator + 1),
    domain: domain ?? url.hostname,
    hostOnly: !domain,
    path: values.get('path') ?? (url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/'),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  }
}

export class UnexpectedMusicWebLoginTarget extends Error {
  constructor(
    readonly hostname: string,
    readonly protocol: string,
  ) {
    super('The music service sign-in returned an unexpected callback.')
  }
}

export async function finishMusicWebLogin(
  callback: URL,
  isLoginTarget: (url: URL) => boolean,
): Promise<{ cookies: LoginCookie[]; data: unknown }> {
  const cookies = new Map<string, LoginCookie>()
  let url = callback
  for (let redirects = 0; redirects < 4; redirects += 1) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !isLoginTarget(url)) {
      throw new UnexpectedMusicWebLoginTarget(url.hostname, url.protocol)
    }
    const requestCookies = [...cookies.values()]
      .filter(
        (cookie) =>
          (cookie.hostOnly ? url.hostname === cookie.domain : matchesHost(url.hostname, cookie.domain)) &&
          (url.pathname === cookie.path ||
            url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`)) &&
          (cookie.expiresAt === null || cookie.expiresAt > Date.now()),
      )
      .map(({ name, value }) => `${name}=${value}`)
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json, text/html',
        ...(requestCookies.length ? { Cookie: requestCookies.join('; ') } : {}),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null)
    if (!response) throw new Error('The music service did not finish the sign-in.')
    for (const header of response.headers.getSetCookie()) {
      const cookie = readLoginCookie(header, url)
      if (!cookie) continue
      const key = `${cookie.domain}${cookie.path}:${cookie.name}`
      if (!cookie.value || (cookie.expiresAt !== null && cookie.expiresAt <= Date.now())) cookies.delete(key)
      else if (cookieValue.safeParse(cookie.value).success) cookies.set(key, cookie)
    }
    const location = response.headers.get('location')
    if (!location || response.status < 300 || response.status > 399) {
      const data: unknown = await readBoundedBody(response, 16_384)
        .then((body) => JSON.parse(new TextDecoder().decode(body)))
        .catch(() => null)
      return { cookies: [...cookies.values()], data }
    }
    await response.body?.cancel().catch(() => undefined)
    url = new URL(location, url)
    if (url.protocol === 'http:' && isLoginTarget(url)) url.protocol = 'https:'
  }
  throw new Error('The music service sign-in did not finish.')
}

export function webAccount(account: MusicWebCredentials | null): ConnectedMusicAccount | null {
  if (!account || (account.expiresAt !== null && account.expiresAt <= Date.now())) return null
  return { externalAccountId: account.accountId, displayName: account.name || account.accountId, avatarUrl: null }
}

export function sessionCookies(account: MusicWebCredentials): string {
  return Object.entries(account.cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
}

export function accountFromCookies(
  cookies: LoginCookie[],
  allowed: ReadonlySet<string>,
  accountHost: string,
  accountId: string,
  name: string,
  supplementalCookies?: Record<string, string>,
): MusicWebCredentials | null {
  const accountCookies = cookies.filter(
    ({ name, hostOnly, domain }) =>
      allowed.has(name) && (hostOnly ? accountHost === domain : matchesHost(accountHost, domain)),
  )
  const expiries = accountCookies.flatMap(({ expiresAt }) => (expiresAt === null ? [] : [expiresAt]))
  const credentials = musicWebCredentials.safeParse({
    accountId,
    name: name.slice(0, 200),
    cookies: { ...Object.fromEntries(accountCookies.map(({ name, value }) => [name, value])), ...supplementalCookies },
    expiresAt: expiries.length ? Math.min(...expiries) : null,
  })
  return credentials.success ? credentials.data : null
}

export function decodeCookie(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
