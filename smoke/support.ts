import {
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  test as base,
  devices,
  expect,
} from '@playwright/test'

type Session = { id: string; name: string; role: string }
type SignedIn = { user: Session; state: Awaited<ReturnType<BrowserContext['storageState']>> }

export const test = base.extend<object, { signedIn: SignedIn }>({
  signedIn: [
    async ({ playwright }, use, worker) => {
      const email = process.env.SMOKE_EMAIL
      const password = process.env.SMOKE_PASSWORD
      if (!email || !password) throw new Error('Set SMOKE_EMAIL and SMOKE_PASSWORD before running pnpm smoke.')

      const baseURL = worker.project.use.baseURL
      if (!baseURL) throw new Error('Set a smoke target URL.')
      const origin = new URL(baseURL).origin
      const api = await playwright.request.newContext({
        baseURL,
        userAgent: devices['Desktop Chrome'].userAgent,
        extraHTTPHeaders: { origin },
        timeout: 20_000,
      })
      let authenticated = false
      try {
        await expectStatus(
          api.post('/auth/sign-in/email', { data: { email, password }, maxRedirects: 0 }),
          'Password sign-in',
          200,
        )
        authenticated = true
        const { user } = await read<{ user: Session }>(api.get('/auth/session'), 'Read signed-in account')
        expect(user.role, 'The smoke account must be an administrator').toBe('admin')
        const state = await api.storageState()
        state.origins = [{ origin, localStorage: [{ name: 'language', value: 'en-US' }] }]
        await use({ user, state })
      } finally {
        try {
          if (authenticated) await expectStatus(api.post('/auth/sign-out'), 'Sign out of smoke session', 200)
        } finally {
          await api.dispose()
        }
      }
    },
    { scope: 'worker' },
  ],
  storageState: async ({ signedIn }, use) => use(signedIn.state),
})

export { expect }

export async function expectStatus(pending: Promise<APIResponse>, action: string, ...statuses: number[]) {
  const response = await pending.catch(() => {
    throw new Error(`${action} did not receive an HTTP response.`)
  })
  if (!statuses.includes(response.status())) {
    throw new Error(`${action} returned HTTP ${response.status()} (expected ${statuses.join(' or ')}).`)
  }
  return response
}

export async function read<T>(pending: Promise<APIResponse>, action: string): Promise<T> {
  const response = await expectStatus(pending, action, 200)
  return response.json().catch(() => {
    throw new Error(`${action} did not return JSON.`)
  }) as Promise<T>
}

export async function* records<T>(api: APIRequestContext, resource: string, params: Record<string, string> = {}) {
  for (let page = 1; ; page++) {
    const { items, pagination } = await read<{ items: T[]; pagination: { totalPages: number } }>(
      api.get(resource, { params: { ...params, page, pageSize: 50 }, timeout: 10_000 }),
      `List ${resource} (page ${page})`,
    )
    yield* items
    if (page >= pagination.totalPages) return
  }
}
