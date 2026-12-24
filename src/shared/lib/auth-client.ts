import { passkeyClient } from '@better-auth/passkey/client'
import { createAuthClient } from 'better-auth/client'
import { adminClient } from 'better-auth/client/plugins'

export const authClient = createAuthClient({
  baseURL: typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
  basePath: '/auth',
  plugins: [passkeyClient(), adminClient()],
  fetchOptions: { customFetchImpl: (input, init) => fetch(input, init) },
})
