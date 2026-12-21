import { problem } from '@server/kernel/http'
import { adoptSiteOrigin } from '@server/modules/platform'
import type { Context, MiddlewareHandler } from 'hono'
import type { IdentityEnv } from './env'

export const requireAuthMiddleware: MiddlewareHandler<IdentityEnv> = async (c, next) => {
  const session = await c.get('deps').accounts.getSession(c.req.raw.headers)
  if (!session) return problem(c, 401, 'authentication-required', 'Authentication required')
  if (session.user.mustChangePassword) {
    return problem(c, 403, 'password-change-required', 'Choose your own password before using Airtrove')
  }
  c.set('principal', { userId: session.user.id, role: session.user.role })
  c.set('sessionId', session.id)
  c.set('user', session.user)
  if (session.user.role === 'admin') await adoptRequestOrigin(c)
  await next()
}

async function adoptRequestOrigin(c: Context<IdentityEnv>) {
  if (c.env.siteOriginSource !== 'request' || !c.env.PUBLIC_APP_ORIGIN) return
  c.env.PUBLIC_APP_ORIGIN = await adoptSiteOrigin(c.get('deps'), c.env.PUBLIC_APP_ORIGIN, Date.now())
  c.env.siteOriginSource = 'setting'
}
