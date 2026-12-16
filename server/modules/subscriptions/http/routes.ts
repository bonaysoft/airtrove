import { Hono } from 'hono'
import { registerConnectorRoutes } from './connectors'
import type { SubscriptionsEnv } from './env'
import { registerImportListRoutes } from './import-lists'
import { registerSubscriptionRoutes } from './subscriptions'

function routesOf(register: (routes: Hono<SubscriptionsEnv>) => void): Hono<SubscriptionsEnv> {
  const routes = new Hono<SubscriptionsEnv>()
  register(routes)
  return routes
}

export const subscriptionRoutes = routesOf(registerSubscriptionRoutes)
export const connectorRoutes = routesOf(registerConnectorRoutes)

export const importListRoutes = routesOf(registerImportListRoutes)
