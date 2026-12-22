import { Hono } from 'hono'
import { registerBackgroundTaskRoutes } from './background-tasks'
import type { PlatformEnv } from './env'
import { registerHashCacheRoutes } from './hash-cache'
import { registerInstanceSettingsRoutes } from './instance-settings'
import { registerLicenseRoutes } from './license'
import { registerLiveRoutes } from './live'
import { registerVersionRoutes } from './version'

function routesOf(register: (routes: Hono<PlatformEnv>) => void): Hono<PlatformEnv> {
  const routes = new Hono<PlatformEnv>()
  register(routes)
  return routes
}

export const backgroundTaskRoutes = routesOf(registerBackgroundTaskRoutes)
export const hashCacheRoutes = routesOf(registerHashCacheRoutes)
export const licenseRoutes = routesOf(registerLicenseRoutes)
export const liveRoutes = routesOf(registerLiveRoutes)
export const instanceSettingsRoutes = routesOf(registerInstanceSettingsRoutes)
export const versionRoutes = routesOf(registerVersionRoutes)
