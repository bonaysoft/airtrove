import type { SessionUser } from '@/shared/lib/identity'
import { server } from '@/test/msw'
import { renderRoutes } from '@/test/render-routes'

export { noAvailability } from '@/test/render-routes'

export function renderApp(
  path: string,
  options: { role?: SessionUser['role']; session?: Record<string, unknown> | (() => Record<string, unknown>) } = {},
) {
  return renderRoutes(server, path, options)
}
