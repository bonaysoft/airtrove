import { Hono } from 'hono'
import type { RequestsEnv } from './env'
import { registerFulfilmentRoutes } from './fulfilment-rules'
import { registerRequestDownloadRoutes } from './request-downloads'
import { registerRequestRoutes } from './requests'

function routesOf(register: (routes: Hono<RequestsEnv>) => void): Hono<RequestsEnv> {
  const routes = new Hono<RequestsEnv>()
  register(routes)
  return routes
}

export const requestRoutes = routesOf(registerRequestRoutes)
export const fulfilmentRuleRoutes = routesOf(registerFulfilmentRoutes)
export const requestDownloadRoutes = routesOf(registerRequestDownloadRoutes)
