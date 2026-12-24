import { expect } from 'vitest'

export function createMockZpanOAuth(origin: string) {
  const clients = new Map<string, string>()
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string }>()
  const refreshTokens = new Map<string, string>()
  const accessTokens = new Set<string>()
  const registrations: Array<Record<string, unknown>> = []
  let issued = 0

  function issue(clientId: string) {
    issued += 1
    const refreshToken = `zpan-refresh-${issued}`
    const accessToken = `zpan-access-${issued}`
    refreshTokens.set(refreshToken, clientId)
    accessTokens.add(accessToken)
    return Response.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: 900,
    })
  }

  return {
    registrations,
    authorized(request: Request): boolean {
      const header = request.headers.get('Authorization') ?? ''
      return header.startsWith('Bearer ') && accessTokens.has(header.slice('Bearer '.length))
    },
    revokeAll() {
      refreshTokens.clear()
      accessTokens.clear()
    },
    approve(authorizationUrl: string): string {
      const url = new URL(authorizationUrl)
      expect(`${url.origin}${url.pathname}`).toBe(`${origin}/api/auth/oauth2/authorize`)
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
      expect(url.searchParams.get('scope')).toBe('offline_access objects:read objects:create quota:read')
      const code = `zpan-code-${codes.size + 1}`
      codes.set(code, {
        clientId: url.searchParams.get('client_id') ?? '',
        challenge: url.searchParams.get('code_challenge') ?? '',
        redirectUri: url.searchParams.get('redirect_uri') ?? '',
      })
      const callback = new URL(url.searchParams.get('redirect_uri') ?? '')
      callback.searchParams.set('code', code)
      callback.searchParams.set('state', url.searchParams.get('state') ?? '')
      return `${callback.pathname}${callback.search}`
    },
    async handle(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url)
      if (url.origin !== origin) return undefined
      if (url.pathname === '/.well-known/oauth-authorization-server/api/auth') {
        return Response.json({
          issuer: `${origin}/api/auth`,
          authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
          token_endpoint: `${origin}/api/auth/oauth2/token`,
          registration_endpoint: `${origin}/api/auth/oauth2/register`,
        })
      }
      if (url.pathname === '/api/auth/oauth2/register' && request.method === 'POST') {
        const body = (await request.json()) as Record<string, unknown>
        registrations.push(body)
        const clientId = `zpan-client-${clients.size + 1}`
        clients.set(clientId, `zpan-client-secret-${clients.size + 1}`)
        return Response.json({ client_id: clientId, client_secret: clients.get(clientId) }, { status: 201 })
      }
      if (url.pathname === '/api/auth/oauth2/token' && request.method === 'POST') {
        const [clientId, clientSecret] = atob((request.headers.get('Authorization') ?? '').replace(/^Basic /u, ''))
          .split(':')
          .map(decodeURIComponent)
        if (!clientId || clients.get(clientId) !== clientSecret) {
          return Response.json({ error: 'invalid_client' }, { status: 401 })
        }
        const form = new URLSearchParams(await request.text())
        if (form.get('grant_type') === 'authorization_code') {
          const code = codes.get(form.get('code') ?? '')
          codes.delete(form.get('code') ?? '')
          const challenge = btoa(
            String.fromCharCode(
              ...new Uint8Array(
                await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier') ?? '')),
              ),
            ),
          )
            .replace(/\+/gu, '-')
            .replace(/\//gu, '_')
            .replace(/=+$/u, '')
          if (
            !code ||
            code.clientId !== clientId ||
            code.challenge !== challenge ||
            code.redirectUri !== form.get('redirect_uri')
          ) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          }
          return issue(clientId)
        }
        if (form.get('grant_type') === 'refresh_token') {
          const refreshToken = form.get('refresh_token') ?? ''
          if (refreshTokens.get(refreshToken) !== clientId) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          }
          refreshTokens.delete(refreshToken)
          return issue(clientId)
        }
        return Response.json({ error: 'unsupported_grant_type' }, { status: 400 })
      }
      return undefined
    },
  }
}

type ApiFetch = (path: string, init?: RequestInit & { cookie?: string }) => Promise<Response> | Response

export async function authorizeZpanStorage(
  apiFetch: ApiFetch,
  zpan: ReturnType<typeof createMockZpanOAuth>,
  cookie: string,
  endpoint: string,
): Promise<string> {
  const start = await apiFetch(`/api/zpan-authorization?${new URLSearchParams({ endpoint })}`, { cookie })
  expect(start.status).toBe(302)
  const transactionCookie = (start.headers.get('set-cookie') ?? '').split(';', 1)[0]
  expect(transactionCookie).toMatch(/^zpan_authorization=/u)
  const callback = await apiFetch(zpan.approve(start.headers.get('location') ?? ''), {
    cookie: `${cookie}; ${transactionCookie}`,
  })
  const page = await callback.text()
  expect(callback.status, page).toBe(200)
  const message = JSON.parse(page.match(/var m=(\{.*?\});/u)?.[1] ?? 'null') as {
    type: string
    authorization: string
  }
  expect(message.type).toBe('zpan-authorization')
  return message.authorization
}
