import { afterEach, describe, expect, it, vi } from 'vitest'
import { AliyunDriveGrantError, AliyunDriveOAuthError } from '../ports'
import { createAliyunDriveOAuth } from './aliyundrive-oauth'

const CLIENT = { clientId: 'app-1', clientSecret: 'app-secret-1' }

function oauthAnswering(token: () => Response, account: () => Response = () => Response.json({ name: 'Owner' })) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.pathname === '/oauth/access_token') return token()
    if (url.pathname === '/oauth/users/info') return account()
    return new Response(null, { status: 404 })
  })
  return createAliyunDriveOAuth(fetchMock as typeof fetch, () => 1_000_000)
}

const tokens = (body: Record<string, unknown>) => () => Response.json(body)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Aliyun Drive OAuth client', () => {
  it('calls the global fetch when none is given', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ access_token: 'access', refresh_token: 'refresh-2', expires_in: 7200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      createAliyunDriveOAuth().refresh({ client: CLIENT, refreshToken: 'refresh-1' }),
    ).resolves.toMatchObject({ accessToken: 'access', refreshToken: 'refresh-2' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('tells a refused grant from another failure of the token endpoint', async () => {
    const refused = oauthAnswering(() => Response.json({ code: 'RefreshTokenExpired' }, { status: 400 }))
    await expect(refused.refresh({ client: CLIENT, refreshToken: 'refresh-1' })).rejects.toThrow(AliyunDriveGrantError)

    const unavailable = oauthAnswering(() => new Response('busy', { status: 503 }))
    const failure = unavailable.refresh({ client: CLIENT, refreshToken: 'refresh-1' })
    await expect(failure).rejects.toThrow(AliyunDriveOAuthError)
    await expect(failure).rejects.not.toThrow(AliyunDriveGrantError)
  })

  it.each([
    [{ refresh_token: 'refresh-2', expires_in: 7200 }, 'without an access token'],
    [{ access_token: 'access', expires_in: 7200 }, 'without a refresh token'],
    [{ access_token: 'access', refresh_token: 'refresh-2' }, 'without the lifetime of its access token'],
  ])('refuses a token answer %j', async (body, message) => {
    const oauth = oauthAnswering(tokens(body))
    await expect(oauth.refresh({ client: CLIENT, refreshToken: 'refresh-1' })).rejects.toThrow(message)
  })

  it('names the account and fails when Aliyun Drive does not answer for it', async () => {
    const answer = tokens({ access_token: 'access', refresh_token: 'refresh-2', expires_in: 7200 })
    const redeem = (account: () => Response) =>
      oauthAnswering(answer, account).redeemCode({ client: CLIENT, code: 'code-1', redirectUri: 'https://app.test/cb' })

    await expect(redeem(() => Response.json({ name: 'Owner' }))).resolves.toMatchObject({
      account: 'Owner',
      expiresAt: 1_000_000 + 7_200_000,
    })
    await expect(redeem(() => new Response(null, { status: 500 }))).rejects.toThrow(AliyunDriveOAuthError)
  })
})
